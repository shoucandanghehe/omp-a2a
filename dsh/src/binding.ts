import { randomUUID } from "node:crypto";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-user-questions";
import { rejectionText, signatureFingerprint } from "../../src/approval";
import type { HubClient } from "../../src/hub/client";
import {
	ALL_TARGET,
	type DeliveryEvent,
	type HistoryQuery,
	normalizeRequestTarget,
	parseMessageRef,
} from "../../src/hub/realtime-types";
import { type A2aLanguage, detectA2aLanguage } from "../../src/locale";
import type { MessageView } from "../../src/operations";
import { RoomConnections } from "../../src/room-connections";
import { AGENT_NAME_RE, ROOM_NAME_RE } from "../../src/types";
import { materializeAttachments, snapshotAttachments } from "./attachments";
import type { Config } from "./config";
import { formatInboundRelay, formatSendApprovalDetail, getUiCopy } from "./ui";

declare module "@deepseek-ai/dsh-llm" {
	interface MessageSourceMap {
		"omp-a2a": { kind: "omp-a2a"; form: "relay" };
	}
}

function messageDetails(
	message: MessageView,
	attachments: readonly FileAttachmentRef[],
) {
	return {
		room: message.room,
		ref: message.messageRef,
		from: message.from.name,
		target: message.target.type === "all" ? [ALL_TARGET] : message.target.names,
		replyTo: message.replyTo ?? null,
		senderApproval: message.userApproval
			? ("sender-confirmed" as const)
			: ("unsigned" as const),
		attachments,
	};
}

export interface SendInput {
	room?: string;
	target: string[];
	text: string;
	attachments?: string[];
	replyTo?: string;
	messageId?: string;
	requestUserSignature?: boolean;
}

/** Live membership, tools and file/approval work for one exact DSH Agent. */
export class Binding {
	readonly #lifetime = new AbortController();
	readonly #connections: RoomConnections;
	readonly #errors = new Map<string, string>();
	readonly #delivery = new Map<string, DeliveryEvent>();
	readonly #files = new Map<string, FileAttachmentRef>();
	readonly #pending = new Set<string>();
	readonly #rejected = new Set<string>();
	readonly #language: A2aLanguage;
	#closing?: Promise<boolean>;

	constructor(
		readonly agent: Agent,
		readonly client: HubClient,
		readonly config: Config,
		readonly current: () => Agent | undefined,
		language: A2aLanguage = config.language ?? detectA2aLanguage(),
	) {
		this.#language = language;
		this.#connections = new RoomConnections({
			getClient: async () => client,
			events: {
				onConnected: (room) => this.#errors.delete(room),
				onDisconnected: (room) =>
					this.#errors.set(room, "Hub disconnected; reconnecting"),
				onConnectError: (room, message, retrying) => {
					this.#errors.set(
						room,
						retrying ? `${message}; reconnecting` : message,
					);
				},
				onDelivery: (room, event) => this.#delivery.set(room, event),
				onError: (room, error) =>
					agent.ctx.logger.warn(`[omp-a2a] ${room}: ${error.message}`),
				onMessage: async (_runtime, message, signal) => {
					this.#assertCurrent();
					if (!this.#allowed(message.from.name))
						throw new Error("Sender is not in allowedPeers");
					const files = await materializeAttachments(
						this.agent,
						message.attachments,
						signal,
					);
					signal.throwIfAborted();
					this.#assertCurrent();
					const summary = {
						...messageDetails(message, files),
						text: message.text,
					};
					this.agent.followup(
						createUserMessage({
							source: { kind: "omp-a2a", form: "relay" },
							content: [
								{
									type: "text",
									text: formatInboundRelay(summary, this.#language),
								},
								...files.map((attachment) => ({
									type: "file" as const,
									attachment,
								})),
							],
						}),
					);
					this.#rememberFiles(files);
				},
			},
		});
	}

	#assertCurrent() {
		this.#lifetime.signal.throwIfAborted();
		if (this.current() !== this.agent)
			throw new Error("A2A session binding is no longer current");
	}

	#rememberFiles(files: readonly FileAttachmentRef[]) {
		for (const file of files)
			this.#files.set(`${file.attachmentId}\0${file.name}`, file);
	}

	#allowed(peer: string) {
		return !this.config.allowedPeers || this.config.allowedPeers.includes(peer);
	}

	#runtime(room?: string, ref?: string) {
		this.#assertCurrent();
		if (ref) {
			const referencedRoom = parseMessageRef(ref).room;
			if (room !== undefined && room !== referencedRoom)
				throw new Error("Room conflicts with the message reference");
			room = referencedRoom;
		}
		if (room === undefined) {
			const rooms = this.#connections.entries();
			if (rooms.length > 1)
				throw new Error("Specify a Room when joined to several Rooms");
			room = rooms[0]?.[0];
			if (!room && this.#errors.size === 1)
				room = this.#errors.keys().next().value;
		}
		if (!room) throw new Error("Join a Room with /a2a join <room> <name>");
		const runtime = this.#connections.get(room);
		if (!runtime?.connected)
			throw new Error(
				`${room}: ${this.#errors.get(room) ?? "A2A is not connected"}`,
			);
		return runtime;
	}

	async join(room: string, name: string) {
		this.#assertCurrent();
		if (!ROOM_NAME_RE.test(room)) throw new Error(`Invalid Room name: ${room}`);
		if (!AGENT_NAME_RE.test(name))
			throw new Error(`Invalid peer name: ${name}`);
		this.#errors.delete(room);
		const result = await this.#connections.connect(
			room,
			name,
			this.client.baseUrl,
		);
		if (!result && this.#connections.get(room)?.self?.name !== name)
			throw new Error(`Join for ${room} was superseded or disconnected`);
		return result;
	}

	async leave(room?: string) {
		this.#assertCurrent();
		if (room !== undefined) {
			this.#errors.delete(room);
			this.#delivery.delete(room);
		} else {
			this.#errors.clear();
			this.#delivery.clear();
		}
		return await this.#connections.disconnect(room);
	}

	status() {
		this.#assertCurrent();
		const entries = this.#connections.snapshots();
		const joined = new Set(entries.map(({ room }) => room));
		return [
			...entries.map((state) => ({
				...state,
				peers: state.peers.filter((peer) => this.#allowed(peer)),
				error: this.#errors.get(state.room),
				delivery: this.#delivery.get(state.room),
			})),
			...[...this.#errors]
				.filter(([room]) => !joined.has(room))
				.map(([room, error]) => ({
					room,
					state: "disconnected" as const,
					self: undefined,
					peers: [],
					error,
					delivery: undefined,
				})),
		];
	}

	async history(
		{ room, ...query }: Omit<HistoryQuery, "room"> & { room?: string },
		signal: AbortSignal,
	) {
		const runtime = this.#runtime(room, query.before ?? query.after);
		const active = AbortSignal.any([
			signal,
			this.#lifetime.signal,
			runtime.connectionToken(),
		]);
		const page = await runtime.history(query, { signal: active });
		const self = runtime.self?.name;
		const messages = page.filter(
			(message) =>
				message.from.name === self || this.#allowed(message.from.name),
		);
		const files: FileAttachmentRef[] = [];
		const results = [];
		for (const message of messages) {
			const attachments = await materializeAttachments(
				this.agent,
				message.attachments,
				active,
			);
			files.push(...attachments);
			results.push({
				...messageDetails(message, attachments),
				text: message.text,
			});
		}
		active.throwIfAborted();
		this.#assertCurrent();
		this.#rememberFiles(files);
		return {
			room: runtime.room ?? room,
			messages: results,
			before: page[0]?.messageRef,
			after: page.at(-1)?.messageRef,
			files,
		};
	}

	async send(input: SendInput, callerSignal: AbortSignal) {
		const runtime = this.#runtime(input.room, input.replyTo);
		const connectionToken = runtime.connectionToken();
		const signal = AbortSignal.any([
			callerSignal,
			this.#lifetime.signal,
			connectionToken,
		]);
		const target = normalizeRequestTarget(input.target);
		if (target[0] === ALL_TARGET && this.config.allowedPeers)
			throw new Error(
				"Broadcast is unavailable with allowedPeers; name the intended peers",
			);
		if (target.some((peer) => !this.#allowed(peer)))
			throw new Error("Target is not in allowedPeers");
		const { text, replyTo } = input;
		if (!text.trim()) throw new Error("Text must be nonempty");
		const requested = input.attachments ?? [];
		const attachments = await snapshotAttachments(
			this.agent,
			requested,
			this.#files.values(),
			signal,
		);
		const messageId = input.messageId ?? randomUUID();
		const room = runtime.room;
		const from = runtime.self;
		if (!room || !from) throw new Error("A2A is not connected");
		signal.throwIfAborted();
		if (input.requestUserSignature) {
			const pending = signatureFingerprint({
				room,
				from,
				target,
				text,
				replyTo,
				messageId,
				attachments,
			});
			if (this.#rejected.has(pending)) throw new Error(rejectionText(null));
			if (this.#pending.has(pending))
				throw new Error("An identical approval request is already pending");
			const approval = this.agent.ctx.get("approval");
			if (
				approval &&
				(approval.overrideOf(this.agent.session) ?? approval.config.policy) ===
					"never"
			)
				throw new Error(
					"This DSH session's approval policy prohibits requesting a sender signature",
				);
			const questions = this.agent.ctx.get("userQuestions");
			if (!questions)
				throw new Error(
					"Sender approval requires a connected DSH user interface; nothing was sent",
				);
			this.#pending.add(pending);
			try {
				const copy = getUiCopy(this.#language).approval;
				const approve = copy.approve;
				const reject = copy.reject;
				const id = "a2a-send";
				const detail = formatSendApprovalDetail(
					{
						room,
						from: from.name,
						target,
						text,
						replyTo,
						attachments,
					},
					this.#language,
				);
				const result = await questions.ask({
					agent: this.agent,
					signal,
					questions: [
						{
							id,
							question: copy.question,
							detail,
							options: [{ label: reject }, { label: approve }],
							intent: { kind: "approval", approve, reject },
						},
					],
				});
				signal.throwIfAborted();
				const answer = result.answers.find((item) => item.id === id);
				if (
					answer?.selected.length !== 1 ||
					answer.custom !== undefined ||
					answer.selected[0] !== approve
				) {
					if (answer?.selected[0] === reject) this.#rejected.add(pending);
					throw new Error(
						answer?.selected[0] === reject
							? rejectionText(null)
							: "A2A approval was not granted; nothing was sent",
					);
				}
			} finally {
				this.#pending.delete(pending);
			}
		}
		this.#assertCurrent();
		return await runtime.message(
			{
				target,
				text,
				attachments,
				replyTo,
				messageId,
				...(input.requestUserSignature
					? { userApproval: { kind: "omp-ui" } }
					: {}),
			},
			{ signal, connectionToken },
		);
	}

	close() {
		this.#lifetime.abort(new Error("A2A session binding disposed"));
		this.#closing ??= this.#connections.disconnect();
		return this.#closing;
	}
}
