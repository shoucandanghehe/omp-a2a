import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type {} from "@deepseek-ai/dsh-commands";
import { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";
import {
	UserQuestionError,
	type UserQuestionService,
} from "@deepseek-ai/dsh-user-questions";
import { HubClient } from "../../src/hub/client";
import { ALL_TARGET } from "../../src/hub/realtime-types";
import { detectA2aLanguage } from "../../src/locale";
import { Binding } from "./binding";
import { type Config, validateConfig } from "./config";
import {
	formatHelp,
	formatHistoryTranscript,
	formatMessageToolOutput,
	formatPeersToolOutput,
	formatRoomDetail,
	formatRoomOptionLabel,
	formatRoomsList,
	formatStatusReport,
	getUiCopy,
} from "./ui";

export type { Config } from "./config";
export const name = "omp-a2a";
export const inject = ["agents", "commands"];

const INLINE_JOIN_LIMIT = 4;

export function apply(ctx: Context, input: Config) {
	const config = validateConfig(input);
	const language = config.language ?? detectA2aLanguage();
	const copy = getUiCopy(language);
	const client = new HubClient(config.hubUrl);
	const sessions = new Map<
		Agent,
		{ binding: Binding; ready: Promise<void>; dispose: () => unknown }
	>();
	let stopped = false;
	let autoJoined = false;

	const detach = async (agent: Agent) => {
		const entry = sessions.get(agent);
		if (!entry) return;
		sessions.delete(agent);
		await Promise.all([entry.binding.close(), entry.dispose()]);
	};

	async function bind(agent: Agent) {
		if (stopped || ctx.agents.get(agent.id) !== agent)
			throw new Error("A2A requires a live DSH session");
		const previous = sessions.get(agent);
		if (previous) {
			await previous.ready;
			return previous.binding;
		}
		const binding = new Binding(
			agent,
			client,
			config,
			() => ctx.agents.get(agent.id),
			language,
		);
		const fork = agent.ctx.plugin({
			name: "omp-a2a-session-tools",
			inject: ["tools"],
			apply(scope: Context) {
				scope.tools.register(
					defineTool({
						name: "a2a_peers",
						description:
							"List your identities and addressable peers by A2A Room. The user manages memberships with /a2a.",
						parameters: {},
						output: {
							schema: { type: "string" },
							render: (_args, value) => [{ type: "text", text: value }],
						},
						async execute(_args, exec) {
							if (exec.agent !== agent)
								throw new Error("Tool caller is not the bound session");
							return formatPeersToolOutput(binding.status(), language);
						},
					}),
				);
				scope.tools.register(
					defineTool({
						name: "a2a_message",
						description: `Send to one or more peers in a Room, or ["${ALL_TARGET}"] for a Room broadcast. Use a2a_peers first. Specify room when joined to several Rooms; replyTo chooses the Room for a reply. Use requestUserSignature for sender-side approval. Replies arrive automatically; continue work or end your turn.`,
						parameters: {
							room: { type: "string" },
							target: {
								type: "array",
								items: { type: "string" },
								required: true,
							},
							text: { type: "string", required: true },
							attachments: {
								type: "array",
								items: { type: "string" },
								description:
									"Attachment IDs or unique filenames of files/images visible in this DSH session",
							},
							replyTo: { type: "string" },
							messageId: { type: "string" },
							requestUserSignature: { type: "boolean" },
						},
						output: {
							schema: { type: "string" },
							render: (_args, value) => [{ type: "text", text: value }],
						},
						async execute(args, exec) {
							if (exec.agent !== agent)
								throw new Error("Tool caller is not the bound session");
							const result = await binding.send(args, exec.signal);
							return formatMessageToolOutput(
								{
									ref: result.message.messageRef,
									replayed: result.replayed,
									...(!result.replayed
										? { recipients: result.recipients }
										: {}),
								},
								language,
							);
						},
					}),
				);
				scope.tools.register(
					defineTool({
						name: "a2a_history",
						description:
							"Read past A2A Room messages and attachments. Specify room when joined to several Rooms. before and after are mutually exclusive message references. Never poll for new replies.",
						parameters: {
							room: { type: "string" },
							before: { type: "string" },
							after: { type: "string" },
							from: { type: "string" },
							limit: { type: "integer" },
						},
						output: {
							schema: {
								type: "object",
								additionalProperties: false,
								properties: {
									text: { type: "string", required: true },
									files: {
										type: "array",
										required: true,
										items: {
											type: "object",
											additionalProperties: false,
											properties: {
												attachmentId: { type: "string", required: true },
												name: { type: "string", required: true },
												bytes: { type: "integer", required: true },
											},
										},
									},
								},
							},
							render: (_args, value) => [
								{ type: "text", text: value.text },
								...value.files.map((file) => ({
									type: "file" as const,
									attachment: {
										...file,
										attachmentId: AttachmentId(file.attachmentId),
									},
								})),
							],
						},
						async execute(args, exec) {
							if (exec.agent !== agent)
								throw new Error("Tool caller is not the bound session");
							const { files, room, messages, before, after } =
								await binding.history(args, exec.signal);
							return {
								text: formatHistoryTranscript(room, messages, language, {
									before,
									after,
								}),
								files,
							};
						},
					}),
				);
			},
		});
		const ready = Promise.resolve(fork).then(() => undefined);
		sessions.set(agent, { binding, ready, dispose: () => fork.dispose() });
		try {
			await ready;
			return binding;
		} catch (error) {
			await detach(agent);
			throw error;
		}
	}

	async function askChoice(
		menu: UserQuestionService,
		agent: Agent,
		signal: AbortSignal,
		id: string,
		question: string,
		detail: string | undefined,
		options: readonly string[],
	): Promise<string | undefined> {
		const { answers } = await menu.ask({
			agent,
			signal,
			questions: [
				{
					id,
					question,
					...(detail !== undefined ? { detail } : {}),
					options: options.map((label) => ({ label })),
				},
			],
		});
		const answer = answers.find((item) => item.id === id);
		const selected = answer?.selected[0];
		return answer?.selected.length === 1 &&
			answer.custom === undefined &&
			selected !== undefined &&
			options.includes(selected)
			? selected
			: undefined;
	}

	async function askText(
		menu: UserQuestionService,
		agent: Agent,
		signal: AbortSignal,
		id: string,
		question: string,
		detail?: string,
	): Promise<string | undefined> {
		const { answers } = await menu.ask({
			agent,
			signal,
			questions: [
				{
					id,
					question,
					...(detail !== undefined ? { detail } : {}),
				},
			],
		});
		return answers.find((item) => item.id === id)?.custom?.trim();
	}

	async function confirmDeleteRoom(
		agent: Agent,
		room: string,
		signal: AbortSignal,
	): Promise<{ kind: "success" | "error"; text: string }> {
		const questions = agent.ctx.get("userQuestions");
		if (!questions) return { kind: "error", text: copy.menu.deleteRequiresUi };
		const approve = copy.menu.deleteApprove;
		const reject = copy.menu.deleteReject;
		const id = "a2a-delete";
		const result = await questions.ask({
			agent,
			signal,
			questions: [
				{
					id,
					question: copy.menu.deleteQuestion,
					detail: copy.menu.deleteDetail(room),
					options: [{ label: reject }, { label: approve }],
					intent: { kind: "approval", approve, reject },
				},
			],
		});
		const answer = result.answers.find((item) => item.id === id);
		if (
			answer?.selected.length !== 1 ||
			answer.custom !== undefined ||
			answer.selected[0] !== approve
		)
			return { kind: "success", text: copy.menu.roomKept };
		signal.throwIfAborted();
		return {
			kind: "success",
			text: (await client.deleteRoom(room, { signal }))
				? copy.menu.deletedRoom(room)
				: copy.menu.roomNotFound(room),
		};
	}

	async function joinRoom(
		agent: Agent,
		room: string,
		peer: string,
		signal: AbortSignal,
	): Promise<{ kind: "success" | "error"; text: string }> {
		const bound = await bind(agent);
		signal.throwIfAborted();
		const failure = await bound.join(room, peer);
		return failure
			? {
					kind: "error",
					text: `${room}: ${failure.error.message}${failure.retrying ? "; reconnecting" : ""}`,
				}
			: { kind: "success", text: copy.menu.joinedAs(room, peer) };
	}

	ctx.commands.register({
		name: "a2a",
		description: "Manage A2A Rooms for this DSH session",
		input: {
			hint: "status | rooms | join <room> <name> | leave <room> | history [room] | help",
		},
		async handler({ agent, rawInput, signal }) {
			const trimmed = rawInput.trim();
			const [command, ...args] = trimmed ? trimmed.split(/\s+/) : [];
			const binding = sessions.get(agent)?.binding;
			const success = (text: string) => ({ kind: "success" as const, text });
			signal.throwIfAborted();

			if (command === "help" && !args.length) {
				return success(formatHelp(language));
			}

			if (command === "status" && !args.length) {
				return success(
					formatStatusReport(client.baseUrl, binding?.status() ?? [], language),
				);
			}

			if (!command) {
				const menu = agent.ctx.get("userQuestions");
				if (!menu) {
					const report = formatStatusReport(
						client.baseUrl,
						binding?.status() ?? [],
						language,
					);
					return success(`${report}\n\n${formatHelp(language)}`);
				}

				try {
					while (true) {
						signal.throwIfAborted();
						const currentBinding = sessions.get(agent)?.binding;
						const status = currentBinding?.status() ?? [];
						let allRooms: string[] = [];
						let listingError: string | undefined;
						try {
							allRooms = (await client.listRooms({ signal })).map(
								({ name }) => name,
							);
						} catch (error) {
							signal.throwIfAborted();
							listingError =
								error instanceof Error ? error.message : String(error);
						}

						const activeRooms = status.filter(
							(entry) => entry.state !== "disconnected",
						);
						const activeNames = new Set(activeRooms.map(({ room }) => room));
						const joinable = allRooms.filter((name) => !activeNames.has(name));

						type MainAction =
							| { kind: "manage"; room: string }
							| { kind: "join"; room: string }
							| { kind: "join-picker" }
							| { kind: "create" }
							| { kind: "delete-picker" };

						const actions = new Map<string, MainAction>();
						const options: string[] = [];

						for (const entry of activeRooms) {
							const label = formatRoomOptionLabel(entry, language);
							actions.set(label, { kind: "manage", room: entry.room });
							options.push(label);
						}

						if (joinable.length <= INLINE_JOIN_LIMIT) {
							for (const roomName of joinable) {
								const label = copy.menu.join(roomName);
								actions.set(label, { kind: "join", room: roomName });
								options.push(label);
							}
						} else {
							const label = copy.menu.joinPicker(joinable.length);
							actions.set(label, { kind: "join-picker" });
							options.push(label);
						}

						if (!listingError) {
							actions.set(copy.menu.createAndJoin, { kind: "create" });
							options.push(copy.menu.createAndJoin);
							if (allRooms.length > 0) {
								actions.set(copy.menu.deletePicker, { kind: "delete-picker" });
								options.push(copy.menu.deletePicker);
							}
						}
						options.push(copy.menu.close);

						const detail = formatStatusReport(
							client.baseUrl,
							status,
							language,
							{
								availableCount: joinable.length,
								listingError,
								compact: true,
							},
						);
						const picked = await askChoice(
							menu,
							agent,
							signal,
							"a2a-rooms",
							copy.title,
							detail,
							options,
						);
						const action = picked ? actions.get(picked) : undefined;
						if (!action) {
							return success(
								formatStatusReport(client.baseUrl, status, language),
							);
						}

						if (action.kind === "manage") {
							const entry = status.find(({ room }) => room === action.room);
							if (!entry) continue;
							const roomOptions = [
								...(entry.state === "connected" ? [copy.menu.viewHistory] : []),
								copy.menu.rename(entry.self),
								copy.menu.leave(entry.room),
								copy.menu.back,
								copy.menu.close,
							];
							const roomPick = await askChoice(
								menu,
								agent,
								signal,
								"a2a-room-actions",
								copy.roomTitle(entry.room),
								formatRoomDetail(client.baseUrl, entry, language),
								roomOptions,
							);
							if (!roomPick || roomPick === copy.menu.close) {
								return success(
									formatStatusReport(client.baseUrl, status, language),
								);
							}
							if (roomPick === copy.menu.back) continue;
							if (roomPick === copy.menu.viewHistory && currentBinding) {
								const page = await currentBinding.history(
									{ room: entry.room },
									signal,
								);
								const transcript = formatHistoryTranscript(
									entry.room,
									page.messages,
									language,
									{ before: page.before, after: page.after },
								);
								await askChoice(
									menu,
									agent,
									signal,
									"a2a-history",
									copy.menu.viewHistory,
									transcript,
									[copy.menu.close],
								);
								return success(transcript);
							}
							if (roomPick === copy.menu.leave(entry.room) && currentBinding) {
								const left = await currentBinding.leave(entry.room);
								if (currentBinding.status().length === 0) await detach(agent);
								return success(
									left
										? copy.menu.leftRoom(entry.room)
										: copy.menu.notInRoom(entry.room),
								);
							}
							const newName = await askText(
								menu,
								agent,
								signal,
								"a2a-name",
								copy.menu.askPeerName(entry.room),
							);
							if (!newName) return success(copy.menu.noChanges);
							return await joinRoom(agent, entry.room, newName, signal);
						}

						if (action.kind === "join" || action.kind === "join-picker") {
							let targetRoom = action.kind === "join" ? action.room : undefined;
							if (!targetRoom) {
								const chosen = await askChoice(
									menu,
									agent,
									signal,
									"a2a-join-pick",
									copy.menu.chooseRoomToJoin,
									undefined,
									[...joinable, copy.menu.back],
								);
								if (!chosen || chosen === copy.menu.back) continue;
								targetRoom = chosen;
							}
							const peerName = await askText(
								menu,
								agent,
								signal,
								"a2a-name",
								copy.menu.askPeerName(targetRoom),
							);
							if (!peerName) return success(copy.menu.noChanges);
							return await joinRoom(agent, targetRoom, peerName, signal);
						}

						if (action.kind === "create") {
							const roomName = await askText(
								menu,
								agent,
								signal,
								"a2a-room-name",
								copy.menu.askRoomName,
							);
							if (!roomName) return success(copy.menu.noChanges);
							await client.createRoom({ name: roomName }, { signal });
							const peerName = await askText(
								menu,
								agent,
								signal,
								"a2a-name",
								copy.menu.askPeerName(roomName),
								copy.menu.askJoinAfterCreate(roomName),
							);
							if (!peerName) return success(copy.menu.createdOnly(roomName));
							return await joinRoom(agent, roomName, peerName, signal);
						}

						if (action.kind === "delete-picker") {
							const chosen = await askChoice(
								menu,
								agent,
								signal,
								"a2a-delete-pick",
								copy.menu.chooseRoomToDelete,
								undefined,
								[...allRooms, copy.menu.back],
							);
							if (!chosen || chosen === copy.menu.back) continue;
							return await confirmDeleteRoom(agent, chosen, signal);
						}
					}
				} catch (error) {
					if (
						error instanceof UserQuestionError &&
						error.code === "NO_PROVIDER"
					) {
						const report = formatStatusReport(
							client.baseUrl,
							binding?.status() ?? [],
							language,
						);
						return success(`${report}\n\n${formatHelp(language)}`);
					}
					throw error;
				}
			}

			const [room, peer] = args;
			signal.throwIfAborted();

			if (command === "rooms" && !args.length) {
				const rooms = await client.listRooms({ signal });
				const joined = new Set(
					(binding?.status() ?? [])
						.filter((entry) => entry.state !== "disconnected")
						.map((entry) => entry.room),
				);
				return success(formatRoomsList(rooms, joined, language));
			}

			if (command === "join" && args.length === 2) {
				return await joinRoom(agent, room, peer, signal);
			}

			if (
				(command === "leave" && args.length === 1) ||
				(command === "leave-all" && !args.length)
			) {
				if (!binding) return success(copy.menu.notJoinedAny);
				const left = await binding.leave(room);
				if (binding.status().length === 0) await detach(agent);
				if (!left)
					return success(
						room ? copy.menu.notInRoom(room) : copy.menu.notJoinedAny,
					);
				return success(room ? copy.menu.leftRoom(room) : copy.menu.leftAll);
			}

			if (command === "history" && args.length <= 1) {
				if (!binding) return { kind: "error", text: copy.menu.joinFirst };
				const { room: resolvedRoom, messages } = await binding.history(
					{ room },
					signal,
				);
				return success(
					formatHistoryTranscript(resolvedRoom, messages, language),
				);
			}

			if (command === "create" && args.length === 1) {
				await client.createRoom({ name: room }, { signal });
				return success(copy.menu.createdOnly(room));
			}

			if (command === "delete" && args.length === 1) {
				return await confirmDeleteRoom(agent, room, signal);
			}

			return { kind: "error", text: formatHelp(language) };
		},
	});

	async function startup(agent: Agent): Promise<undefined> {
		if (
			autoJoined ||
			agent.id !== config.sessionId ||
			!config.room ||
			!config.name
		)
			return;
		autoJoined = true;
		const { room, name } = config;
		try {
			const binding = await bind(agent);
			void binding
				.join(room, name)
				.catch((error: unknown) =>
					ctx.logger.warn(`[omp-a2a] ${String(error)}`),
				);
		} catch (error) {
			ctx.logger.warn(`[omp-a2a] ${String(error)}`);
		}
		return undefined;
	}
	ctx.on("agent/created", ({ agent }) => startup(agent), { global: true });
	ctx.on(
		"agent/disposed",
		({ agent }) => {
			void detach(agent).catch((error: unknown) =>
				ctx.logger.warn(`[omp-a2a] ${String(error)}`),
			);
		},
		{ global: true },
	);
	ctx.effect(() => async () => {
		stopped = true;
		await Promise.all([...sessions.keys()].map(detach));
	});
	if (config.sessionId !== undefined) {
		const agent = ctx.agents.get(SessionId(config.sessionId));
		if (agent) return startup(agent);
	}
}
