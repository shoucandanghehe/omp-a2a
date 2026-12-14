import { loadLocalConfig } from "../config";
import {
	callDaemonJson,
	type DrainContextResponse,
	probeDaemonHealth,
} from "./ipc";
import { conversationSocketPath } from "./paths";

const A2A_TOOL_NAMES = new Set([
	"a2a_peers",
	"a2a_message",
	"a2a_history",
	"a2a_control",
]);

export type AgyHookInput = {
	hookEventName?: string;
	conversationId?: string;
	cwd?: string;
	invocationNum?: number;
	lastUserInput?: string;
	toolCall?: {
		id?: string;
		name?: string;
		args?: Record<string, unknown>;
	};
};

export type AgyHookOutput = Record<string, unknown>;

export type HandleAgyHookOptions = {
	stateRoot: string;
	drainTimeoutMs?: number;
};

function isOurA2aMcpTool(toolCall: AgyHookInput["toolCall"]): boolean {
	if (toolCall?.name !== "call_mcp_tool") return false;
	const args = toolCall.args;
	if (!args || typeof args !== "object") return false;
	const toolName = args.ToolName;
	const serverName = args.ServerName;
	if (typeof toolName !== "string" || !A2A_TOOL_NAMES.has(toolName)) {
		return false;
	}
	if (typeof serverName !== "string") return false;
	return serverName === "a2a" || serverName.endsWith("_a2a");
}

export async function handleAgyHook(
	payload: AgyHookInput,
	options: HandleAgyHookOptions,
): Promise<AgyHookOutput> {
	const conversationId = payload.conversationId?.trim();
	const cwd = payload.cwd?.trim();

	switch (payload.hookEventName) {
		case "PreToolUse": {
			if (!isOurA2aMcpTool(payload.toolCall)) return {};
			const existingArgs =
				payload.toolCall?.args?.Arguments &&
				typeof payload.toolCall.args.Arguments === "object"
					? (payload.toolCall.args.Arguments as Record<string, unknown>)
					: {};
			const nextArgs: Record<string, unknown> = { ...existingArgs };
			if (conversationId) nextArgs._conversationId = conversationId;
			if (cwd) nextArgs._cwd = cwd;
			return {
				decision: "allow",
				overwrite: { Arguments: nextArgs },
			};
		}

		case "SessionStart": {
			if (!cwd || !conversationId) return {};
			const socketPath = conversationSocketPath(
				options.stateRoot,
				conversationId,
			);
			const health = await probeDaemonHealth(socketPath, 150);
			if (health) return {};
			try {
				const config = loadLocalConfig(cwd);
				if (
					!config ||
					config.autoConnect === false ||
					config.rooms.length === 0
				) {
					return {};
				}
				const roomsList = config.rooms
					.map((entry) => `${entry.room} (as ${entry.name})`)
					.join(", ");
				return {
					injectSteps: [
						{
							systemMessage: {
								systemMessage: `[omp-a2a] Workspace configures Room(s): ${roomsList}. Not connected yet; user can run /a2a connect to join this session.`,
							},
						},
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					injectSteps: [
						{
							systemMessage: {
								systemMessage: `[omp-a2a] Local configuration error: ${message}`,
							},
						},
					],
				};
			}
		}

		case "PreInvocation": {
			if (!conversationId) return {};
			const socketPath = conversationSocketPath(
				options.stateRoot,
				conversationId,
			);
			try {
				const drained = await callDaemonJson<DrainContextResponse>(
					socketPath,
					"/context/drain",
					{
						method: "POST",
						body: {
							invocationNum: payload.invocationNum,
							lastUserInput: payload.lastUserInput,
						},
						timeoutMs: options.drainTimeoutMs ?? 250,
					},
				);
				if (!drained.messages || drained.messages.length === 0) return {};
				return {
					injectSteps: [
						{
							systemMessage: {
								systemMessage: drained.messages.join("\n"),
							},
						},
					],
				};
			} catch {
				return {};
			}
		}

		default:
			return {};
	}
}
