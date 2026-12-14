import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

export function resolveAgyStateRoot(
	env: Record<string, string | undefined> = process.env,
): string {
	const configured = env.OMP_A2A_AGY_STATE_DIR?.trim();
	if (configured) return path.resolve(configured);
	const uid =
		typeof process.getuid === "function" ? String(process.getuid()) : "user";
	return path.join(os.tmpdir(), `omp-a2a-agy-${uid}`);
}

export function conversationHash(conversationId: string): string {
	return createHash("sha256").update(conversationId).digest("hex").slice(0, 16);
}

export function socketsDirPath(stateRoot: string): string {
	return path.join(stateRoot, "sockets");
}

export function conversationSocketPath(
	stateRoot: string,
	conversationId: string,
): string {
	return path.join(
		socketsDirPath(stateRoot),
		`${conversationHash(conversationId)}.sock`,
	);
}

export function conversationMetaPath(
	stateRoot: string,
	conversationId: string,
): string {
	return path.join(
		socketsDirPath(stateRoot),
		`${conversationHash(conversationId)}.json`,
	);
}

export function agyInboxRootPath(stateRoot: string): string {
	return path.join(stateRoot, "inbox");
}
