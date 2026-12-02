import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { AttachmentId } from "@deepseek-ai/dsh-attachment";
import type {} from "@deepseek-ai/dsh-commands";
import { SessionId } from "@deepseek-ai/dsh-session";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { UserQuestionError } from "@deepseek-ai/dsh-user-questions";
import { HubClient } from "../../src/hub/client";
import { ALL_TARGET } from "../../src/hub/realtime-types";
import { Binding } from "./binding";
import { type Config, validateConfig } from "./config";

export type { Config } from "./config";
export const name = "omp-a2a";
export const inject = ["agents", "commands"];

const HELP = [
	"/a2a — open the current session's Room chooser",
	"/a2a rooms — list Rooms on the Hub",
	"/a2a join <room> <name> — join from the current DSH session",
	"/a2a leave <room> | leave-all — disconnect this session",
	"/a2a status — inspect memberships, peers and delivery",
	"/a2a history [room] — show recent history",
	"/a2a create <room> | delete <room> — manage Rooms",
].join("\n");

export function apply(ctx: Context, input: Config) {
	const config = validateConfig(input);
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
		const binding = new Binding(agent, client, config, () =>
			ctx.agents.get(agent.id),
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
							return JSON.stringify(binding.status());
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
							return JSON.stringify({
								ref: result.message.messageRef,
								replayed: result.replayed,
								...(!result.replayed ? { recipients: result.recipients } : {}),
							});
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
							const { files, ...page } = await binding.history(
								args,
								exec.signal,
							);
							return { text: JSON.stringify(page), files };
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

	ctx.commands.register({
		name: "a2a",
		description: "Manage A2A Rooms for this DSH session",
		input: {
			hint: "rooms | join <room> <name> | leave <room> | status | history [room]",
		},
		async handler({ agent, rawInput, signal }) {
			let [command, ...args] = rawInput.trim().split(/\s+/);
			const binding = sessions.get(agent)?.binding;
			const success = (text: string) => ({ kind: "success" as const, text });
			const menu = !command ? agent.ctx.get("userQuestions") : undefined;
			signal.throwIfAborted();
			if (
				(!command || command === "status" || command === "help") &&
				!args.length
			) {
				const status = binding?.status() ?? [];
				const rows = status.map((entry) => {
					const self = entry.self ? ` as ${entry.self}` : "";
					const peers = entry.peers.length
						? ` · peers: ${entry.peers.join(", ")}`
						: "";
					const error = entry.error ? ` · ${entry.error}` : "";
					const delivery = entry.delivery
						? ` · last delivery to ${entry.delivery.to}: ${entry.delivery.status}${entry.delivery.status === "failed" ? ` (${entry.delivery.error})` : ""}`
						: "";
					return `${entry.room}: ${entry.state}${self}${peers}${error}${delivery}`;
				});
				const report = `${client.baseUrl}\n${rows.join("\n") || "This session has not joined a Room."}`;
				if (!menu) return success(`${report}\n\n${HELP}`);

				signal.throwIfAborted();
				let names: string[] = [];
				let listingError = "";
				try {
					names = (await client.listRooms({ signal })).map(({ name }) => name);
				} catch (error) {
					signal.throwIfAborted();
					listingError = `\n${error instanceof Error ? error.message : String(error)}`;
				}
				const actions: Array<{
					label: string;
					command: "join" | "leave" | "create" | "history";
					room?: string;
				}> = [];
				for (const name of names) {
					if (
						!status.some(
							(entry) => entry.room === name && entry.state !== "disconnected",
						)
					)
						actions.push({
							label: `Join ${name}`,
							command: "join",
							room: name,
						});
				}
				for (const state of status) {
					if (state.state === "connected")
						actions.push({
							label: `History · ${state.room}`,
							command: "history",
							room: state.room,
						});
					if (state.state !== "disconnected")
						actions.push({
							label: `Leave ${state.room}`,
							command: "leave",
							room: state.room,
						});
				}
				if (!listingError)
					actions.push({ label: "Create a Room", command: "create" });
				try {
					const id = "a2a-rooms";
					const { answers } = await menu.ask({
						agent,
						signal,
						questions: [
							{
								id,
								question: "A2A Rooms",
								detail: `${report}${listingError}`,
								options: [
									...actions.map(({ label }) => ({ label })),
									{ label: "Close" },
								],
							},
						],
					});
					const answer = answers.find((item) => item.id === id);
					const action =
						answer?.selected.length === 1 && answer.custom === undefined
							? actions.find(({ label }) => label === answer.selected[0])
							: undefined;
					if (!action) return success(report);

					command = action.command;
					args = action.room ? [action.room] : [];
					if (command === "join" || command === "create") {
						const value = await menu.ask({
							agent,
							signal,
							questions: [
								{
									id: "a2a-name",
									question:
										command === "join"
											? `Your name in ${action.room}`
											: "Name the new Room",
								},
							],
						});
						const name = value.answers
							.find((item) => item.id === "a2a-name")
							?.custom?.trim();
						if (!name) return success("No changes.");
						args.push(name);
					}
				} catch (error) {
					if (
						error instanceof UserQuestionError &&
						error.code === "NO_PROVIDER"
					)
						return success(`${report}\n\n${HELP}`);
					throw error;
				}
			}
			const [room, peer] = args;
			signal.throwIfAborted();
			if (command === "rooms" && !args.length) {
				const rooms = await client.listRooms({ signal });
				return success(
					rooms.length
						? rooms
								.map(({ name, displayName }) =>
									displayName ? `${name} — ${displayName}` : name,
								)
								.join("\n")
						: "No Rooms. Use /a2a create <room>.",
				);
			}
			if (command === "join" && args.length === 2) {
				const bound = await bind(agent);
				signal.throwIfAborted();
				const failure = await bound.join(room, peer);
				return failure
					? {
							kind: "error",
							text: `${room}: ${failure.error.message}${failure.retrying ? "; reconnecting" : ""}`,
						}
					: success(`Joined ${room} as ${peer}`);
			}
			if (
				(command === "leave" && args.length === 1) ||
				(command === "leave-all" && !args.length)
			) {
				if (!binding) return success("This session has not joined a Room.");
				const left = await binding.leave(room);
				if (binding.status().length === 0) await detach(agent);
				if (!left)
					return success(
						room
							? `${room} was not joined.`
							: "This session has not joined a Room.",
					);
				return success(room ? `Left ${room}` : "Left every A2A Room");
			}
			if (command === "history" && args.length <= 1) {
				if (!binding) return { kind: "error", text: "Join a Room first." };
				const { messages } = await binding.history({ room }, signal);
				const text =
					messages
						.map(({ ref, from, target, text, attachments }) => {
							const labels = attachments.map(({ name }) => name);
							const body = menu
								? `\n${text
										.split("\n")
										.map((line) => `    ${line}`)
										.join("\n")}\n`
								: text;
							return `${ref} · ${from} → ${target.join(", ")}\n${body}${labels.length ? `\nAttachments: ${labels.join(", ")}` : ""}`;
						})
						.join("\n\n") || "No messages.";
				if (menu)
					await menu.ask({
						agent,
						signal,
						questions: [
							{
								id: "a2a-history",
								question: `A2A history · ${room}`,
								detail: text,
								options: [{ label: "Close" }],
							},
						],
					});
				return success(text);
			}
			if (command === "create" && args.length === 1) {
				await client.createRoom({ name: room }, { signal });
				return success(`Created ${room}`);
			}
			if (command === "delete" && args.length === 1) {
				const questions = agent.ctx.get("userQuestions");
				if (!questions)
					return {
						kind: "error",
						text: "Room deletion requires a connected DSH user interface.",
					};
				const approve = "Delete Room";
				const reject = "Keep Room";
				const id = "a2a-delete";
				const result = await questions.ask({
					agent,
					signal,
					questions: [
						{
							id,
							question: "Delete this A2A Room?",
							detail: `Delete ${JSON.stringify(room)} and its message history.`,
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
					return success("Room kept");
				signal.throwIfAborted();
				return success(
					(await client.deleteRoom(room, { signal }))
						? `Deleted ${room}`
						: `Room not found: ${room}`,
				);
			}
			return { kind: "error", text: HELP };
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
