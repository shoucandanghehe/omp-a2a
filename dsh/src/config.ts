import type { A2aLanguage } from "../../src/locale";
import { AGENT_NAME_RE, ROOM_NAME_RE } from "../../src/types";

export interface Config {
	hubUrl: string;
	allowedPeers?: string[];
	/** Optional UI language override ("en" or "zh"). Defaults to locale detection. */
	language?: A2aLanguage;
	/** Optional startup target. Rooms joined from /a2a are live-only. */
	sessionId?: string;
	room?: string;
	name?: string;
}

export function validateConfig(config: Config): Config {
	if (typeof config.hubUrl !== "string" || !config.hubUrl.trim())
		throw new Error("hubUrl must be explicitly configured");
	const url = new URL(config.hubUrl);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/"
	)
		throw new Error("hubUrl must be an HTTP(S) origin without credentials");
	if (
		config.language !== undefined &&
		config.language !== "en" &&
		config.language !== "zh"
	)
		throw new Error('language must be "en" or "zh"');
	if (
		config.sessionId !== undefined ||
		config.room !== undefined ||
		config.name !== undefined
	) {
		if (typeof config.sessionId !== "string" || !config.sessionId.trim())
			throw new Error(
				"Automatic join requires an exact sessionId, Room, and name",
			);
		if (
			!config.room ||
			!ROOM_NAME_RE.test(config.room) ||
			!config.name ||
			!AGENT_NAME_RE.test(config.name)
		)
			throw new Error("Automatic join requires a valid Room and peer name");
	}
	if (
		config.allowedPeers !== undefined &&
		(!Array.isArray(config.allowedPeers) ||
			config.allowedPeers.some(
				(peer) => typeof peer !== "string" || !AGENT_NAME_RE.test(peer),
			))
	)
		throw new Error("allowedPeers must contain explicit peer names");
	return {
		...config,
		hubUrl: url.origin,
		...(config.allowedPeers ? { allowedPeers: [...config.allowedPeers] } : {}),
	};
}
