import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import {
	mountAgentLoopTestDependencies,
	mountAgentLoopTestHarness,
} from "@deepseek-ai/dsh-agent-loop-testkit";
import LocalAttachmentStore from "@deepseek-ai/dsh-attachment-local";
import CommandRuntime from "@deepseek-ai/dsh-commands";
import { ToolCallId, type UserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import UserQuestions, {
	type AskUserQuestionRequest,
} from "@deepseek-ai/dsh-user-questions";
import { WebSocketServer } from "ws";
import { HubClient } from "../../src/hub/client";
import {
	A2aConnection,
	type A2aConnectionEvents,
} from "../../src/hub/connection";
import {
	decodeBinaryPayload,
	encodeBinaryPayload,
} from "../../src/hub/payload";
import type {
	DeliveryEvent,
	RealtimeMessage,
} from "../../src/hub/realtime-types";
import * as plugin from "../src/index";

async function until<T>(
	label: string,
	read: () => T | Promise<T>,
): Promise<NonNullable<T>> {
	const deadline = Date.now() + 5_000;
	do {
		const value = await read();
		if (value) return value;
		await delay(20);
	} while (Date.now() < deadline);
	throw new Error(`Timed out: ${label}`);
}

async function startHub(root: string, port = 0) {
	const child = spawn(
		"bun",
		[
			"run",
			fileURLToPath(new URL("../../tests/dsh-hub-fixture.ts", import.meta.url)),
			String(port),
			root,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	const output = createInterface({ input: child.stdout });
	try {
		const [url] = await once(output, "line", {
			signal: AbortSignal.timeout(5_000),
		});
		assert.equal(typeof url, "string");
		return {
			client: new HubClient(url),
			async stop() {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit", {
					signal: AbortSignal.timeout(4_000),
				});
				child.kill("SIGTERM");
				assert.equal((await exited)[0], 0);
			},
		};
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		output.close();
	}
}

async function mount(ctx: Context, root: string) {
	await mountAgentLoopTestDependencies(ctx);
	await ctx.plugin(CommandRuntime);
	await ctx.plugin(UserQuestions);
	await ctx.plugin(LocalAttachmentStore, { dshHome: join(root, "home") });
	return await mountAgentLoopTestHarness(ctx);
}

async function command(ctx: Context, agent: Agent, input: string) {
	const execution = await ctx.commands.execute(
		agent,
		input,
		[],
		AbortSignal.timeout(4_000),
	);
	assert.ok(execution, `DSH did not dispatch ${input}`);
	return execution.result;
}

async function tool(
	ctx: Context,
	agent: Agent,
	name: string,
	args: object = {},
) {
	const { results } = await ctx.tools.execute({
		agent,
		signal: AbortSignal.timeout(4_000),
		calls: [
			{
				type: "tool-call",
				id: ToolCallId(randomUUID()),
				name,
				arguments: JSON.stringify(args),
			},
		],
	});
	return results[0].result;
}

function textResult(result: ToolExecutionResult) {
	if (result.isError) throw new Error(result.error.message);
	const first = result.content[0];
	assert.ok(first?.type === "text");
	return first.text;
}

test("DSH commands scope multi-Room tools; native attachment and approval cross the real Hub", {
	timeout: 25_000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "dsh-omp-a2a-"));
	const ctx = new Context();
	const peers: A2aConnection[] = [];
	let hub = await startHub(root);
	t.after(async () => {
		try {
			await Promise.all(peers.map((peer) => peer.close()));
			await ctx.fiber.dispose();
		} finally {
			await hub.stop();
			await rm(root, { recursive: true, force: true });
		}
	});
	const connect = async (
		room: string,
		name: string,
		events?: A2aConnectionEvents,
	) => {
		const peer = await A2aConnection.connect({
			baseUrl: hub.client.baseUrl,
			room,
			name,
			events,
		});
		peers.push(peer);
		return peer;
	};
	const harness = await mount(ctx, root);
	const fork = ctx.plugin(plugin, {
		hubUrl: hub.client.baseUrl,
		language: "en",
	});
	await fork;
	const agent = await harness.create(SessionId("chosen"));
	const other = await harness.create(SessionId("other"));
	assert.deepEqual(ctx.tools.schemas(agent), []);
	const missing = await command(ctx, agent, "/a2a join absent dsh");
	assert.equal(missing.kind, "error");
	assert.match(missing.text ?? "", /unknown room: absent; reconnecting/);
	assert.match(
		(await command(ctx, agent, "/a2a status")).text ?? "",
		/\*\*absent\*\*.*Reconnecting[\s\S]*unknown room/,
	);
	await command(ctx, agent, "/a2a leave absent");
	assert.deepEqual(ctx.tools.schemas(agent), []);
	assert.equal(
		(await command(ctx, agent, "/a2a create alpha")).kind,
		"success",
	);
	assert.equal((await command(ctx, agent, "/a2a create beta")).kind, "success");
	assert.match(
		(await command(ctx, agent, "/a2a rooms")).text ?? "",
		/alpha[\s\S]*beta/,
	);
	const deliveries: DeliveryEvent[] = [];
	const outbound: RealtimeMessage[] = [];
	const peer = await connect("alpha", "omp", {
		onDelivery(event) {
			deliveries.push(event);
		},
		onMessage(message) {
			outbound.push(message);
		},
	});
	await connect("alpha", "teammate");
	await connect("beta", "remote-beta");
	const answerMenu = ctx.on(
		"user-questions/request",
		async (request, next) => {
			if (request.agent !== agent) return await next();
			const [question] = request.questions;
			if (question.id === "a2a-rooms") {
				assert.ok(
					question.options?.some(({ label }) => label === "+ Join alpha"),
				);
				return { answers: [{ id: question.id, selected: ["+ Join alpha"] }] };
			}
			assert.equal(question.id, "a2a-name");
			assert.match(question.question, /alpha/);
			return { answers: [{ id: question.id, selected: [], custom: "dsh" }] };
		},
		{ global: true },
	);
	assert.deepEqual(await command(ctx, agent, "/a2a"), {
		kind: "success",
		text: "Joined `alpha` as `dsh`.",
	});
	answerMenu();
	assert.equal(
		(await command(ctx, agent, "/a2a join beta dsh-other")).kind,
		"success",
	);
	assert.deepEqual(
		ctx.tools
			.schemas(agent)
			.map(({ name }) => name)
			.sort(),
		["a2a_history", "a2a_message", "a2a_peers"],
	);
	assert.deepEqual(ctx.tools.schemas(other), []);
	const status = textResult(await tool(ctx, agent, "a2a_peers"));
	assert.match(status, /remote-beta/);
	assert.match(status, /teammate/);
	assert.match(
		JSON.stringify(
			await tool(ctx, agent, "a2a_message", {
				target: ["omp"],
				text: "ambiguous",
			}),
		),
		/Specify a Room/,
	);

	const inbound: UserMessage[] = [];
	ctx.on(
		"agent/inbox/inserted",
		({ agent: receiver, message }) => {
			if (receiver === agent && message.source.kind === "omp-a2a")
				inbound.push(message);
		},
		{ global: true },
	);
	const bytes = Buffer.from([1, 2, 7, 255]);
	const accepted = await peer.send({
		target: ["@all"],
		text: "remote report",
		attachments: [{ name: "report.bin", payload: encodeBinaryPayload(bytes) }],
	});
	const ref = accepted.message.messageRef;
	assert.equal(
		(
			await until("DSH delivery acknowledgement", () =>
				deliveries.find(({ to }) => to === "dsh"),
			)
		).status,
		"delivered",
	);
	const message = await until("native inbox message", () => inbound[0]);
	const attachment = message.content.find(
		(block) => block.type === "file",
	)?.attachment;
	assert.ok(attachment);
	const chunks: Uint8Array[] = [];
	for await (const chunk of ctx.attachments.readFileStream(attachment))
		chunks.push(chunk);
	assert.deepEqual(Buffer.concat(chunks), bytes);
	assert.match(JSON.stringify(message.content[0]), /remote report/);
	const history = await tool(ctx, agent, "a2a_history", { room: "alpha" });
	assert.match(textResult(history), /remote report/);
	assert.ok(
		history.content.some(
			(block) =>
				block.type === "file" &&
				block.attachment.attachmentId === attachment.attachmentId,
		),
	);
	assert.match(
		textResult(await tool(ctx, agent, "a2a_history", { before: ref })),
		/No messages in `alpha` yet\./,
	);
	assert.match(
		JSON.stringify(
			await tool(ctx, agent, "a2a_history", { room: "beta", before: ref }),
		),
		/Room conflicts/,
	);
	let historyShown = false;
	const answerHistoryMenu = ctx.on(
		"user-questions/request",
		async (request, next) => {
			if (request.agent !== agent) return await next();
			const [question] = request.questions;
			if (question.id === "a2a-rooms") {
				const active = question.options?.find(({ label }) =>
					label.startsWith("● alpha"),
				);
				assert.ok(active);
				return { answers: [{ id: question.id, selected: [active.label] }] };
			}
			if (question.id === "a2a-room-actions") {
				return {
					answers: [{ id: question.id, selected: ["View recent history"] }],
				};
			}
			assert.equal(question.id, "a2a-history");
			assert.match(question.detail ?? "", /remote report[\s\S]*report\.bin/);
			historyShown = true;
			return { answers: [{ id: question.id, selected: ["Close"] }] };
		},
		{ global: true },
	);
	assert.equal((await command(ctx, agent, "/a2a")).kind, "success");
	answerHistoryMenu();
	assert.equal(historyShown, true);
	const unrelated = await ctx.attachments.saveFile({
		name: "other-session.bin",
		data: Buffer.from([9]),
	});
	const foreignFile = await tool(ctx, agent, "a2a_message", {
		room: "alpha",
		target: ["omp"],
		text: "must not send",
		attachments: [unrelated.attachmentId],
	});
	assert.ok(foreignFile.isError);
	assert.match(foreignFile.error.message, /not in this DSH session/);

	let answer: "approve" | "reject" = "reject";
	const prompts: AskUserQuestionRequest[] = [];
	ctx.on(
		"user-questions/request",
		async (request, next) => {
			if (request.agent !== agent) return await next();
			prompts.push(request);
			const question = request.questions[0];
			assert.equal(question.intent?.kind, "approval");
			return {
				answers: [{ id: question.id, selected: [question.intent[answer]] }],
			};
		},
		{ global: true },
	);
	const input = {
		target: ["omp", "teammate"],
		text: "send back the report",
		replyTo: ref,
		requestUserSignature: true,
	};
	const rejected = await tool(ctx, agent, "a2a_message", {
		...input,
		messageId: "rejected",
	});
	assert.ok(rejected.isError);
	assert.match(rejected.error.message, /User rejected/);
	assert.equal(
		(await hub.client.history({ room: "alpha" })).messages.length,
		1,
	);
	answer = "approve";
	const reply = await tool(ctx, agent, "a2a_message", {
		...input,
		messageId: "approved",
		attachments: [attachment.attachmentId],
	});
	assert.match(textResult(reply), /`omp`, `teammate`/);
	const sent = await until("approved reply crosses Hub", () => outbound[0]);
	assert.deepEqual(sent.userApproval, { kind: "omp-ui" });
	assert.equal(sent.replyTo, ref);
	assert.deepEqual(decodeBinaryPayload(sent.attachments[0].payload), bytes);
	assert.match(prompts[1].questions[0].detail ?? "", /send back the report/);
	assert.match(prompts[1].questions[0].detail ?? "", /report\.bin/);
	await until("successful delivery appears in DSH status", async () =>
		/Last delivery: `(omp|teammate)` — delivered/.test(
			(await command(ctx, agent, "/a2a status")).text ?? "",
		),
	);
	assert.match(
		textResult(
			await tool(ctx, agent, "a2a_message", {
				room: "beta",
				target: ["@all"],
				text: "broadcast",
			}),
		),
		/remote-beta/,
	);
	assert.equal((await command(ctx, agent, "/a2a leave alpha")).kind, "success");
	await until(
		"alpha Presence released",
		() => !peer.peers().some(({ name }) => name === "dsh"),
	);
	assert.match(
		(await command(ctx, agent, "/a2a status")).text ?? "",
		/\*\*beta\*\*.*Connected/,
	);
	const port = Number(new URL(hub.client.baseUrl).port);
	await hub.stop();
	await until("disconnect reported without unregistering tools", async () =>
		/\*\*beta\*\*.*Reconnecting/.test(
			(await command(ctx, agent, "/a2a status")).text ?? "",
		),
	);
	assert.equal(ctx.tools.schemas(agent).length, 3);
	hub = await startHub(root, port);
	await until("Room reconnects after a real Hub restart", async () =>
		/\*\*beta\*\*.*Connected/.test(
			(await command(ctx, agent, "/a2a status")).text ?? "",
		),
	);
	assert.doesNotMatch(
		(await command(ctx, agent, "/a2a status")).text ?? "",
		/\*\*alpha\*\*.*Connected/,
	);
	await fork.dispose();
	assert.deepEqual(ctx.tools.schemas(agent), []);
	assert.equal(ctx.agents.get(agent.id), agent);
});

test("optional startup join never waits on an unresponsive Hub", {
	timeout: 10_000,
}, async (t) => {
	const root = await mkdtemp(join(tmpdir(), "dsh-omp-a2a-pending-"));
	const ctx = new Context();
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	t.after(async () => {
		try {
			await ctx.fiber.dispose();
		} finally {
			for (const socket of server.clients) socket.terminate();
			const closed = once(server, "close");
			server.close();
			await closed;
			await rm(root, { recursive: true, force: true });
		}
	});
	await once(server, "listening");
	const address = server.address();
	assert.ok(typeof address === "object" && address);
	const harness = await mount(ctx, root);
	const id = SessionId("auto");
	const fork = ctx.plugin(plugin, {
		hubUrl: `http://127.0.0.1:${address.port}`,
		language: "en",
		sessionId: id,
		room: "team",
		name: "dsh",
	});
	await fork;
	const connected = once(server, "connection", {
		signal: AbortSignal.timeout(2_000),
	});
	const [agent] = await Promise.race([
		Promise.all([harness.create(id), connected]),
		delay(2_000).then(() => {
			throw new Error("DSH creation waited for a Hub handshake");
		}),
	]);
	assert.match(
		(await command(ctx, agent, "/a2a status")).text ?? "",
		/\*\*team\*\*.*Connecting/,
	);
	await fork.dispose();
	await until(
		"unload aborts the pending socket",
		() => server.clients.size === 0,
	);
	assert.deepEqual(ctx.tools.schemas(agent), []);
});
