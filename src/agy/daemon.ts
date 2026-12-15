import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { loadLocalConfig, saveLocalConnections } from "../config";
import {
	type AttachmentPath,
	materializeFileAttachments,
	snapshotFileAttachments,
} from "../file-attachments";
import { HubClient, resolveHubUrl } from "../hub/client";
import { decodeBinaryPayload, decodeTextPayload } from "../hub/payload";
import {
	ALL_TARGET,
	normalizeRequestTarget,
	type RealtimeMessage,
} from "../hub/realtime-types";
import type { A2aRuntime, MessageView } from "../operations";
import { RoomConnections } from "../room-connections";
import { safeJson } from "../safe-json";
import { AGENT_NAME_RE, ROOM_NAME_RE } from "../types";
import {
	callDaemonJson,
	type DaemonHealthResponse,
	type DaemonToolResponse,
	type DrainContextRequest,
	type DrainContextResponse,
	probeDaemonHealth,
} from "./ipc";
import {
	agyInboxRootPath,
	conversationMetaPath,
	conversationSocketPath,
	socketsDirPath,
} from "./paths";

const DEFAULT_DELIVERY_TIMEOUT_MS = 1_800;
const DEFAULT_MAX_CONSECUTIVE_AUTO_DELIVERIES = 30;
const DELIVERY_WINDOW_MINUTES = 5;

export const AGY_CONTROL_HELP = [
	"/a2a status                              Hub and Room connection status",
	"/a2a connect [<room>] [--as <name>]      Connect (defaults from .omp/a2a.yml)",
	"/a2a disconnect [<room>]                 Leave one Room or all Rooms",
	"/a2a save                                Save connected Rooms to .omp/a2a.yml",
	"/a2a peers                               List present Agents in connected Rooms",
	"/a2a room list                           List Rooms on the Hub",
	"/a2a room create <name>                  Create a Room",
	"/a2a room delete <name> --confirm        Delete a Room and its history",
	"/a2a history [--room <room>] [--before <ref> | --after <ref>] [--limit <n>] [--from <name>]",
	"/a2a resume                              Resume inbound delivery after circuit-breaker pause",
].join("\n");

export type DeliverToConversation = (params: {
	conversationId: string;
	title: string;
	content: string;
	signal: AbortSignal;
}) => Promise<void>;

export type AgyA2aDaemonOptions = {
	conversationId: string;
	cwd: string;
	stateRoot: string;
	nameOverride?: string;
	home?: string;
	deliveryTimeoutMs?: number;
	maxConsecutiveAutoDeliveries?: number;
	deliverToConversation?: DeliverToConversation;
	log?: (line: string) => void;
};

type ParsedControlArgs = {
	positional: string[];
	flags: Map<string, string | true>;
};

export function parseAgyControlArgs(raw: string): ParsedControlArgs {
	const tokens = raw.trim().split(/\s+/).filter(Boolean);
	const positional: string[] = [];
	const flags = new Map<string, string | true>();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index] as string;
		if (!token.startsWith("--")) {
			positional.push(token);
			continue;
		}
		if (token === "--confirm" || token === "--yes") {
			flags.set(token.slice(2), true);
			continue;
		}
		const value = tokens[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new Error(`${token} requires a value`);
		}
		flags.set(token.slice(2), value);
		index++;
	}
	return { positional, flags };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${field} must be a string`);
	return value;
}

function stringArray(value: unknown, field: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new Error(`${field} must be an array of strings`);
	}
	return value;
}

function parseMessageRefRoom(ref: string): string | undefined {
	const separator = ref.indexOf(":");
	if (separator <= 0) return undefined;
	return ref.slice(0, separator);
}

function targetLabel(message: MessageView): string {
	return message.target.type === "all"
		? ALL_TARGET
		: message.target.names.join(",");
}

function escapeXmlAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function neutralizeMessageTags(value: string): string {
	return value.replace(/<(\/?a2a-message)/gi, "&lt;$1");
}

export function formatAgyInboundMessage(
	message: MessageView,
	attachments: AttachmentPath[],
): { title: string; content: string } {
	const attrs: Array<[string, string]> = [
		["room", message.room],
		["from", message.from.name],
		["ref", message.messageRef],
		["target", targetLabel(message)],
		["at", new Date(message.createdAt).toISOString()],
	];
	if (message.replyTo) attrs.push(["reply_to", message.replyTo]);
	if (attachments.length > 0)
		attrs.push(["attachments", safeJson(attachments)]);
	const attrString = attrs
		.map(([key, value]) => `${key}="${escapeXmlAttr(value)}"`)
		.join(" ");
	const body = neutralizeMessageTags(message.text) || "(empty message)";
	return {
		title: `A2A ${message.room} · ${message.from.name} (${message.messageRef})`,
		content: `<a2a-message ${attrString}>\n${body}\n</a2a-message>`,
	};
}

export function decodeMessageView(message: RealtimeMessage): MessageView {
	const { payload, attachments, ...rest } = message;
	return {
		...rest,
		text: decodeTextPayload(payload),
		attachments: attachments.map(({ name, payload: encoded }) => ({
			name,
			bytes: decodeBinaryPayload(encoded),
		})),
	};
}

export function formatAgyHistoryMessage(
	message: MessageView,
	attachments: AttachmentPath[],
): string {
	const lines = [
		`[a2a message] metadata=${safeJson({
			room: message.room,
			ref: message.messageRef,
			from: message.from.name,
			at: new Date(message.createdAt).toISOString(),
			target: targetLabel(message),
			replyTo: message.replyTo ?? null,
		})}`,
		`text=${safeJson(message.text)}`,
	];
	if (attachments.length > 0) {
		lines.push(`attachments=${safeJson(attachments)}`);
	}
	return lines.join("\n");
}

export function createAgentApiDeliverer(
	options: {
		timeoutMs?: number;
		env?: Record<string, string | undefined>;
	} = {},
): DeliverToConversation {
	const timeoutMs = options.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
	return async ({ conversationId, title, content, signal }) => {
		signal.throwIfAborted();
		const proc = Bun.spawn(
			[
				"agy",
				"agentapi",
				"send-message",
				`--title=${title}`,
				conversationId,
				content,
			],
			{
				stdout: "pipe",
				stderr: "pipe",
				env: options.env ?? process.env,
			},
		);

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			proc.kill();
		}, timeoutMs);
		const onAbort = () => proc.kill();
		signal.addEventListener("abort", onAbort, { once: true });

		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
			]);
			if (signal.aborted) {
				throw new Error("A2A delivery cancelled");
			}
			if (timedOut) {
				throw new Error(
					`agy agentapi send-message timed out after ${timeoutMs}ms`,
				);
			}
			if (exitCode !== 0) {
				const detail = stderr.trim() || stdout.trim() || `exit ${exitCode}`;
				throw new Error(`agy agentapi send-message failed: ${detail}`);
			}
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		}
	};
}

export class AgyA2aDaemon {
	readonly conversationId: string;
	readonly cwd: string;
	readonly stateRoot: string;
	readonly socketPath: string;
	readonly metaPath: string;
	readonly inboxRoot: string;

	#options: AgyA2aDaemonOptions;
	#deliver: DeliverToConversation;
	#connections: RoomConnections;
	#clients = new Map<string, HubClient>();
	#server: ReturnType<typeof Bun.serve> | null = null;
	#closed = false;
	#maxConsecutiveAutoDeliveries: number;
	#deliveryTimes: number[] = [];
	#paused = false;
	#lastUserInput: string | undefined;

	// Pending silent context updates drained by PreInvocation hook.
	#connectionDirty = false;
	#presenceDeltas = new Map<string, Map<string, "joined" | "left">>();
	#deliveryNotices: string[] = [];

	constructor(options: AgyA2aDaemonOptions) {
		this.conversationId = options.conversationId;
		this.cwd = options.cwd;
		this.stateRoot = options.stateRoot;
		this.socketPath = conversationSocketPath(
			options.stateRoot,
			options.conversationId,
		);
		this.metaPath = conversationMetaPath(
			options.stateRoot,
			options.conversationId,
		);
		this.inboxRoot = agyInboxRootPath(options.stateRoot);
		this.#options = options;
		this.#maxConsecutiveAutoDeliveries =
			options.maxConsecutiveAutoDeliveries ??
			DEFAULT_MAX_CONSECUTIVE_AUTO_DELIVERIES;
		this.#deliver =
			options.deliverToConversation ??
			createAgentApiDeliverer({ timeoutMs: options.deliveryTimeoutMs });

		this.#connections = new RoomConnections({
			getClient: (hubUrl) => this.#getHubClient(hubUrl),
			events: {
				onConnected: (room, runtime, changed) => {
					if (changed) {
						this.#connectionDirty = true;
						this.#log(`connected to ${room} as ${runtime.self?.name ?? "?"}`);
					}
				},
				onDisconnected: (room) => {
					this.#connectionDirty = true;
					this.#log(`disconnected from ${room}; reconnecting`);
				},
				onConnectError: (room, message, retrying) => {
					this.#connectionDirty = true;
					this.#log(
						`connect error on ${room}: ${message}${retrying ? " (retrying)" : ""}`,
					);
				},
				onMessage: (runtime, message, signal) =>
					this.#deliverInbound(runtime, message, signal),
				onPresenceJoined: (room, peer) => {
					this.#recordPresenceDelta(room, peer.name, "joined");
					this.#log(`${room}: ${peer.name} joined`);
				},
				onPresenceLeft: (room, peer) => {
					this.#recordPresenceDelta(room, peer.name, "left");
					this.#log(`${room}: ${peer.name} left`);
				},
				onDelivery: (room, event) => {
					if (event.status === "failed") {
						this.#deliveryNotices.push(
							`[a2a delivery] room=${room} to=${event.to} messageId=${event.messageId} status=failed error=${safeJson(event.error ?? "unconfirmed")}`,
						);
					}
					this.#log(
						`${room}: delivery ${event.messageId} to ${event.to}: ${event.status}${event.status === "failed" ? ` (${event.error})` : ""}`,
					);
				},
				onError: (room, error) => {
					this.#log(`${room}: realtime error: ${error.message}`);
				},
			},
		});
	}

	async start(): Promise<void> {
		if (this.#server) return;
		await mkdir(socketsDirPath(this.stateRoot), {
			recursive: true,
			mode: 0o700,
		});
		await mkdir(this.inboxRoot, { recursive: true, mode: 0o700 });

		// If a previous daemon is still alive for this conversation, shut it down cleanly.
		const existing = await probeDaemonHealth(this.socketPath, 300);
		if (existing && existing.pid !== process.pid) {
			try {
				await callDaemonJson(this.socketPath, "/shutdown", {
					method: "POST",
					timeoutMs: 1_500,
				});
			} catch {
				// Best-effort handover.
			}
			await Bun.sleep(100);
		}
		await rm(this.socketPath, { force: true });

		this.#server = Bun.serve({
			unix: this.socketPath,
			fetch: (request) => this.#handleHttp(request),
		});
		await chmod(this.socketPath, 0o600);
		await writeFile(
			this.metaPath,
			JSON.stringify(
				{
					pid: process.pid,
					conversationId: this.conversationId,
					cwd: this.cwd,
					socketPath: this.socketPath,
					startedAt: new Date().toISOString(),
				},
				null,
				2,
			),
			{ mode: 0o600 },
		);
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		await this.#connections.disconnect();
		if (this.#server) {
			this.#server.stop(true);
			this.#server = null;
		}
		await Promise.all([
			rm(this.socketPath, { force: true }),
			rm(this.metaPath, { force: true }),
		]);
	}

	getHealth(): DaemonHealthResponse {
		return {
			ok: true,
			pid: process.pid,
			conversationId: this.conversationId,
			cwd: this.cwd,
			paused: this.#paused,
			rooms: this.#connections.snapshots(),
		};
	}

	async autoConnectFromConfig(overrides?: {
		room?: string;
		name?: string;
	}): Promise<string[]> {
		const config = loadLocalConfig(this.cwd);
		const hubUrl = resolveHubUrl({
			hubUrl: config?.hubUrl,
			home: this.#options.home,
		});
		if (overrides?.room) {
			const saved = config?.rooms.find((r) => r.room === overrides.room);
			const name = overrides.name ?? this.#options.nameOverride ?? saved?.name;
			if (!name) {
				throw new Error(
					`Missing Agent name for Room ${overrides.room}; pass --as <name> or configure .omp/a2a.yml`,
				);
			}
			return [await this.#connectOne(overrides.room, name, hubUrl)];
		}

		if (!config || config.rooms.length === 0) {
			return ["No Rooms configured in .omp/a2a.yml"];
		}
		const results: string[] = [];
		for (const entry of config.rooms) {
			const name = overrides?.name ?? this.#options.nameOverride ?? entry.name;
			try {
				results.push(await this.#connectOne(entry.room, name, hubUrl));
			} catch (error) {
				results.push(`Failed to connect ${entry.room}: ${errorMessage(error)}`);
			}
		}
		return results;
	}

	drainContext(request: DrainContextRequest = {}): DrainContextResponse {
		if (
			request.invocationNum === 0 &&
			typeof request.lastUserInput === "string" &&
			request.lastUserInput.trim().length > 0 &&
			request.lastUserInput !== this.#lastUserInput
		) {
			this.#lastUserInput = request.lastUserInput;
			this.#deliveryTimes.length = 0;
		}

		const messages: string[] = [];
		if (this.#connectionDirty) {
			this.#connectionDirty = false;
			const snaps = this.#connections.snapshots();
			if (snaps.length === 0) {
				messages.push("[a2a connection] disconnected");
			} else {
				const summary = snaps
					.map((s) => `${s.room}=${s.state}${s.self ? `(${s.self})` : ""}`)
					.join(", ");
				messages.push(`[a2a connection] ${summary}`);
			}
		}

		for (const [room, deltas] of this.#presenceDeltas) {
			const joined: string[] = [];
			const left: string[] = [];
			for (const [name, state] of deltas) {
				if (state === "joined") joined.push(name);
				else left.push(name);
			}
			const parts: string[] = [];
			if (joined.length > 0) parts.push(`joined=${joined.join(",")}`);
			if (left.length > 0) parts.push(`left=${left.join(",")}`);
			if (parts.length > 0) {
				messages.push(`[a2a presence] room=${room} ${parts.join(" ")}`);
			}
		}
		this.#presenceDeltas.clear();

		if (this.#deliveryNotices.length > 0) {
			messages.push(...this.#deliveryNotices.splice(0));
		}

		return { messages };
	}

	#recordPresenceDelta(
		room: string,
		name: string,
		event: "joined" | "left",
	): void {
		let deltas = this.#presenceDeltas.get(room);
		if (!deltas) {
			deltas = new Map();
			this.#presenceDeltas.set(room, deltas);
		}
		const previous = deltas.get(name);
		if (previous && previous !== event) {
			// Net zero churn (joined then left or left then joined).
			deltas.delete(name);
			if (deltas.size === 0) this.#presenceDeltas.delete(room);
		} else {
			deltas.set(name, event);
		}
	}

	async #getHubClient(hubUrl: string): Promise<HubClient> {
		const cached = this.#clients.get(hubUrl);
		if (cached) return cached;
		const client = await HubClient.connect({ hubUrl });
		this.#clients.set(hubUrl, client);
		return client;
	}

	#resolveHubUrlForDir(cwd: string): string {
		const pinned = this.#connections.hubUrl;
		if (pinned) return pinned;
		const config = loadLocalConfig(cwd);
		return resolveHubUrl({ hubUrl: config?.hubUrl, home: this.#options.home });
	}

	async #connectOne(
		room: string,
		name: string,
		hubUrl: string,
	): Promise<string> {
		if (!ROOM_NAME_RE.test(room)) throw new Error(`invalid Room name: ${room}`);
		if (!AGENT_NAME_RE.test(name)) {
			throw new Error(`invalid Agent name: ${name}`);
		}
		this.#paused = false;
		this.#deliveryTimes.length = 0;
		const failure = await this.#connections.connect(room, name, hubUrl);
		if (failure) {
			const hint = failure.error.message.includes("name_in_use")
				? ` Another session already uses "${name}"; set A2A_NAME or pass --as <name>.`
				: "";
			throw new Error(`${failure.error.message}${hint}`);
		}
		return `Connected to ${room} as ${name} (hub ${hubUrl})`;
	}

	async #deliverInbound(
		runtime: A2aRuntime,
		message: MessageView,
		signal: AbortSignal,
	): Promise<void> {
		signal.throwIfAborted();
		if (this.#paused) {
			throw new Error(
				"A2A auto-delivery is paused by circuit breaker; user must run /a2a resume",
			);
		}
		const cutoff = Date.now() - DELIVERY_WINDOW_MINUTES * 60_000;
		while (this.#deliveryTimes.length && this.#deliveryTimes[0] <= cutoff) {
			this.#deliveryTimes.shift();
		}
		const limit = this.#maxConsecutiveAutoDeliveries;
		if (limit > 0 && this.#deliveryTimes.length >= limit) {
			this.#paused = true;
			const reason = `Auto-delivery paused after ${limit} inbound messages in ${DELIVERY_WINDOW_MINUTES} minutes`;
			try {
				await this.#deliver({
					conversationId: this.conversationId,
					title: "A2A Auto-Delivery Paused",
					content: `[omp-a2a] ${reason}. Review the conversation and run /a2a resume to continue.`,
					signal: AbortSignal.timeout(1_500),
				});
			} catch {
				// Best-effort pause notice.
			}
			throw new Error(`A2A ${reason}`);
		}

		const attachments = await materializeFileAttachments(
			message,
			this.inboxRoot,
			signal,
		);
		if (!runtime.isPublishedConnection(signal)) {
			throw new Error("A2A connection changed before delivery");
		}
		const payload = formatAgyInboundMessage(message, attachments);
		await this.#deliver({
			conversationId: this.conversationId,
			title: payload.title,
			content: payload.content,
			signal,
		});
		if (limit > 0) this.#deliveryTimes.push(Date.now());
	}

	#resolveRoomRuntime(
		explicitRoom?: string,
		replyTo?: string,
	): { room: string; runtime: A2aRuntime } {
		const replyRoom = replyTo ? parseMessageRefRoom(replyTo) : undefined;
		if (explicitRoom && replyRoom && explicitRoom !== replyRoom) {
			throw new Error(
				`Conflicting room "${explicitRoom}" and replyTo "${replyTo}"`,
			);
		}
		const chosen = explicitRoom ?? replyRoom;
		if (chosen) {
			const runtime = this.#connections.get(chosen);
			if (!runtime) {
				throw new Error(`Not connected to Room "${chosen}"`);
			}
			return { room: chosen, runtime };
		}
		const entries = this.#connections.entries();
		if (entries.length === 0) {
			throw new Error("Not connected to any Room. Run /a2a connect first.");
		}
		if (entries.length > 1) {
			throw new Error(
				`Multiple Rooms are connected (${entries.map(([r]) => r).join(", ")}); specify room or replyTo.`,
			);
		}
		const [room, runtime] = entries[0] as [string, A2aRuntime];
		return { room, runtime };
	}

	handlePeers(): DaemonToolResponse {
		const snaps = this.#connections.snapshots();
		if (snaps.length === 0) {
			return {
				text: "Not connected to any Room. The user can connect with /a2a connect.",
				isError: true,
			};
		}
		const sections = snaps.map((snap) => {
			if (snap.state !== "connected" || !snap.self) {
				return `Room: ${snap.room}\nStatus: ${snap.state}`;
			}
			const list =
				snap.peers.length === 0
					? "No other Agents are present."
					: snap.peers.map((name) => `- ${name}`).join("\n");
			return `Room: ${snap.room}\nSelf: ${snap.self}\nAddressable peers:\n${list}`;
		});
		if (this.#paused) {
			sections.push(
				"Note: inbound auto-delivery is currently paused by circuit breaker; run /a2a resume.",
			);
		}
		return { text: sections.join("\n\n") };
	}

	async handleMessage(
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<DaemonToolResponse> {
		if (typeof args.text !== "string") throw new Error("text must be a string");
		const explicitRoom = optionalString(args.room, "room");
		const replyTo = optionalString(args.replyTo, "replyTo");
		const sources = stringArray(args.attachments, "attachments");
		const requestedId = optionalString(args.messageId, "messageId");
		const projectDir = optionalString(args.cwd, "cwd") ?? this.cwd;
		const target = normalizeRequestTarget(args.target);
		const { runtime } = this.#resolveRoomRuntime(explicitRoom, replyTo);
		const connectionToken = runtime.connectionToken();
		const combinedSignal = AbortSignal.any([signal, connectionToken]);
		const attachments = await snapshotFileAttachments(
			sources,
			projectDir,
			combinedSignal,
		);
		if (!runtime.isPublishedConnection(connectionToken)) {
			throw new Error("A2A message cancelled after connection change");
		}
		const messageId = requestedId ?? randomUUID();
		const accepted = await runtime.message(
			{
				target,
				text: args.text,
				attachments,
				replyTo,
				messageId,
			},
			{ signal: combinedSignal, connectionToken },
		);
		const result = accepted.replayed
			? `Previously accepted ref=${accepted.message.messageRef}; no redelivery was attempted`
			: `Sent to ${target[0] === ALL_TARGET ? `${accepted.recipients.length} Agents` : target.join(", ")} ref=${accepted.message.messageRef} attachments=${attachments.length}`;
		return { text: result };
	}

	async handleHistory(
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<DaemonToolResponse> {
		const explicitRoom = optionalString(args.room, "room");
		const before = optionalString(args.before, "before");
		const after = optionalString(args.after, "after");
		const from = optionalString(args.from, "from");
		const limit = args.limit;
		if (
			limit !== undefined &&
			(typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
		) {
			throw new Error("limit must be a positive integer");
		}
		if (before && after) {
			throw new Error("before and after cannot be combined");
		}

		let messages: MessageView[];
		const tracked = explicitRoom
			? this.#connections.get(explicitRoom)
			: this.#connections.entries().length === 1
				? this.#connections.entries()[0]?.[1]
				: undefined;
		if (tracked) {
			messages = await tracked.history(
				{ before, after, from, limit },
				{ signal },
			);
		} else if (explicitRoom) {
			const hubUrl = this.#resolveHubUrlForDir(this.cwd);
			const client = await this.#getHubClient(hubUrl);
			const page = await client.history(
				{ room: explicitRoom, before, after, from, limit },
				{ signal },
			);
			messages = page.messages.map(decodeMessageView);
		} else {
			throw new Error(
				this.#connections.entries().length > 1
					? `Multiple Rooms are connected (${this.#connections
							.entries()
							.map(([r]) => r)
							.join(", ")}); specify room.`
					: "Specify room or connect to a Room first.",
			);
		}

		if (messages.length === 0) return { text: "No messages." };
		const formatted: string[] = [];
		for (const message of messages) {
			const attachments = await materializeFileAttachments(
				message,
				this.inboxRoot,
				signal,
			);
			formatted.push(formatAgyHistoryMessage(message, attachments));
		}
		return { text: formatted.join("\n\n") };
	}

	async handleControl(
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<DaemonToolResponse> {
		if (typeof args.command !== "string") {
			throw new Error("command must be a string");
		}
		const projectDir = optionalString(args.cwd, "cwd") ?? this.cwd;
		const { positional, flags } = parseAgyControlArgs(args.command);
		const [command = "status", subcommand, value] = positional;

		switch (command) {
			case "help":
			case "--help":
			case "-h":
				return { text: AGY_CONTROL_HELP };

			case "status":
			case "hub": {
				const lines: string[] = [];
				const snaps = this.#connections.snapshots();
				if (snaps.length === 0) {
					lines.push("Not connected to any Room.");
				} else {
					for (const snap of snaps) {
						lines.push(
							`Room ${snap.room}: ${snap.state}${snap.self ? ` as ${snap.self}` : ""} (${snap.peers.length} peers)`,
						);
					}
				}
				if (this.#paused) {
					lines.push(
						"Inbound auto-delivery: PAUSED (circuit breaker). Run /a2a resume.",
					);
				}
				try {
					const hubUrl = this.#resolveHubUrlForDir(projectDir);
					const client = await this.#getHubClient(hubUrl);
					const meta = await client.meta({ signal });
					lines.push(`Hub ${client.baseUrl} protocol ${meta.protocolVersion}`);
				} catch (error) {
					lines.push(`Hub unavailable: ${errorMessage(error)}`);
				}
				lines.push(`Conversation: ${this.conversationId}`);
				lines.push(`Project directory: ${projectDir}`);
				return { text: lines.join("\n") };
			}

			case "peers":
				return this.handlePeers();

			case "resume":
				this.#paused = false;
				this.#deliveryTimes.length = 0;
				return { text: "A2A inbound auto-delivery resumed." };

			case "connect": {
				const config = loadLocalConfig(projectDir);
				const hubUrl = resolveHubUrl({
					hubUrl: config?.hubUrl,
					home: this.#options.home,
				});
				const asFlag = flags.get("as");
				const asName = typeof asFlag === "string" ? asFlag : undefined;
				if (subcommand) {
					const saved = config?.rooms.find((r) => r.room === subcommand);
					const name = asName ?? this.#options.nameOverride ?? saved?.name;
					if (!name) {
						throw new Error(
							`usage: /a2a connect ${subcommand} --as <name> (no default name in .omp/a2a.yml)`,
						);
					}
					return { text: await this.#connectOne(subcommand, name, hubUrl) };
				}
				if (!config || config.rooms.length === 0) {
					throw new Error(
						"usage: /a2a connect <room> --as <name> (no defaults in .omp/a2a.yml)",
					);
				}
				if (asName && config.rooms.length > 1) {
					throw new Error(
						"Multiple Rooms are configured; specify <room> when using --as <name>.",
					);
				}
				const outputs: string[] = [];
				for (const entry of config.rooms) {
					const name = asName ?? this.#options.nameOverride ?? entry.name;
					outputs.push(await this.#connectOne(entry.room, name, hubUrl));
				}
				return { text: outputs.join("\n") };
			}

			case "disconnect": {
				const disconnected = await this.#connections.disconnect(subcommand);
				if (disconnected) this.#connectionDirty = true;
				return {
					text: disconnected
						? subcommand
							? `Disconnected from ${subcommand}`
							: "Disconnected from all Rooms"
						: subcommand
							? `Not connected to ${subcommand}`
							: "Already disconnected",
				};
			}

			case "save": {
				const hubUrl = this.#connections.hubUrl;
				const liveRooms = this.#connections
					.snapshots()
					.filter((snap) => snap.state === "connected" && snap.self)
					.map((snap) => ({ room: snap.room, name: snap.self as string }));
				if (!hubUrl || liveRooms.length === 0) {
					throw new Error("No connected Rooms to save.");
				}
				const file = saveLocalConnections(projectDir, {
					rooms: liveRooms,
					hubUrl,
				});
				return {
					text: `Saved ${liveRooms.map((r) => `${r.room} (${r.name})`).join(", ")} to ${file}`,
				};
			}

			case "room":
				return await this.#handleRoom(
					subcommand,
					value,
					flags.has("confirm") || flags.has("yes"),
					projectDir,
					signal,
				);

			default:
				return {
					text: `Unknown /a2a command: ${command}\n\n${AGY_CONTROL_HELP}`,
					isError: true,
				};
		}
	}

	async #handleRoom(
		subcommand: string | undefined,
		name: string | undefined,
		confirmed: boolean,
		projectDir: string,
		signal: AbortSignal,
	): Promise<DaemonToolResponse> {
		const hubUrl = this.#resolveHubUrlForDir(projectDir);
		const client = await this.#getHubClient(hubUrl);
		if (!subcommand || subcommand === "list") {
			const rooms = await client.listRooms({ signal });
			return {
				text:
					rooms.length === 0
						? "No Rooms."
						: rooms
								.map(
									(room) =>
										`- ${room.name}${room.description ? `: ${room.description}` : ""}`,
								)
								.join("\n"),
			};
		}
		if (!name || !ROOM_NAME_RE.test(name)) {
			throw new Error(`usage: /a2a room ${subcommand} <name>`);
		}
		if (subcommand === "create") {
			const room = await client.createRoom(
				{ name, createdByCwd: projectDir },
				{ signal },
			);
			return { text: `Created Room ${room.name}` };
		}
		if (subcommand === "delete") {
			if (!confirmed) {
				return {
					text: `Confirmation required: deleting Room "${name}" permanently removes its entire message history. Re-run with: /a2a room delete ${name} --confirm`,
					isError: true,
				};
			}
			const deleted = await client.deleteRoom(name, { signal });
			return {
				text: deleted ? `Deleted Room ${name}` : `Room ${name} does not exist`,
			};
		}
		throw new Error(`Unknown /a2a room command: ${subcommand}`);
	}

	async #handleHttp(request: Request): Promise<Response> {
		const url = new URL(request.url);
		try {
			if (request.method === "GET" && url.pathname === "/health") {
				return Response.json(this.getHealth());
			}
			if (request.method === "POST" && url.pathname === "/shutdown") {
				setTimeout(() => void this.close(), 20);
				return Response.json({ ok: true });
			}
			const body =
				request.method === "POST"
					? ((await request.json().catch(() => ({}))) as Record<
							string,
							unknown
						>)
					: {};
			switch (url.pathname) {
				case "/peers":
					return Response.json(this.handlePeers());
				case "/message":
					return Response.json(await this.handleMessage(body, request.signal));
				case "/history":
					return Response.json(await this.handleHistory(body, request.signal));
				case "/control":
					return Response.json(await this.handleControl(body, request.signal));
				case "/context/drain":
					return Response.json(this.drainContext(body as DrainContextRequest));
				default:
					return new Response("Not Found", { status: 404 });
			}
		} catch (error) {
			return Response.json({
				text: errorMessage(error),
				isError: true,
			} satisfies DaemonToolResponse);
		}
	}

	#log(line: string): void {
		this.#options.log?.(`[omp-a2a-agy] ${line}`);
	}
}
