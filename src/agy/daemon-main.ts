#!/usr/bin/env bun
import { AgyA2aDaemon } from "./daemon";
import { resolveAgyStateRoot } from "./paths";

function parseCliArgs(argv: string[]) {
	let room: string | undefined;
	let name: string | undefined;
	let cwd = process.cwd();
	let conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
	let autoConnect = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i] as string;
		if (arg === "--auto-connect") {
			autoConnect = true;
		} else if (arg === "--room") {
			room = argv[++i];
		} else if (arg === "--as") {
			name = argv[++i];
		} else if (arg === "--cwd") {
			cwd = argv[++i] ?? cwd;
		} else if (arg === "--conversation-id") {
			conversationId = argv[++i];
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return { room, name, cwd, conversationId, autoConnect };
}

const parsed = parseCliArgs(process.argv.slice(2));
if (!parsed.conversationId) {
	console.error(
		"[omp-a2a-agy] Missing ANTIGRAVITY_CONVERSATION_ID (run this daemon inside an agy session via run_command).",
	);
	process.exit(1);
}

const maxBurstRaw = process.env.OMP_A2A_AGY_MAX_AUTO_DELIVERIES?.trim();
const maxBurst =
	maxBurstRaw && /^\d+$/.test(maxBurstRaw)
		? Number.parseInt(maxBurstRaw, 10)
		: undefined;

const daemon = new AgyA2aDaemon({
	conversationId: parsed.conversationId,
	cwd: parsed.cwd,
	stateRoot: resolveAgyStateRoot(),
	nameOverride: process.env.A2A_NAME?.trim() || undefined,
	maxConsecutiveAutoDeliveries: maxBurst,
	log: (line) => console.error(line),
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	try {
		await daemon.close();
	} finally {
		process.exit(0);
	}
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());

await daemon.start();
console.log(
	`[omp-a2a-agy] daemon listening for conversation ${daemon.conversationId}`,
);

if (parsed.room || parsed.autoConnect) {
	try {
		const results = await daemon.autoConnectFromConfig({
			room: parsed.room,
			name: parsed.name,
		});
		for (const line of results) console.log(`[omp-a2a-agy] ${line}`);
	} catch (error) {
		console.error(
			`[omp-a2a-agy] initial connect failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}
