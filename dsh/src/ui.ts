import type { DeliveryEvent } from "../../src/hub/realtime-types";
import type { A2aLanguage } from "../../src/locale";
import { escapeUnicode } from "../../src/safe-json";

export type RoomState =
	| "connected"
	| "connecting"
	| "reconnecting"
	| "disconnected";

export interface RoomStatusEntry {
	room: string;
	state: RoomState;
	self?: string;
	peers: string[];
	error?: string;
	delivery?: DeliveryEvent;
}

export interface RoomListItem {
	name: string;
	displayName?: string;
}

export interface MessageSummary {
	room: string;
	ref: string;
	from: string;
	target: string[];
	replyTo: string | null;
	senderApproval: "sender-confirmed" | "unsigned";
	attachments: readonly { name: string }[];
	text: string;
}

export interface SendApprovalPreview {
	room: string;
	from: string;
	target: readonly string[];
	text: string;
	replyTo?: string;
	attachments: readonly { name: string }[];
}

export interface SendResultSummary {
	ref: string;
	replayed: boolean;
	recipients?: readonly string[];
}

const en = {
	title: "A2A Rooms",
	hub: "Hub",
	state: {
		connected: "Connected",
		connecting: "Connecting",
		reconnecting: "Reconnecting",
		disconnected: "Disconnected",
	},
	as: (name: string) => `as ${code(name)}`,
	peers: "Peers",
	noPeers: "No other peers online",
	lastDelivery: "Last delivery",
	error: "Error",
	notJoined: "Not joined to any Room yet. Run `/a2a` to pick or create one.",
	availableCount: (count: number) =>
		count === 1
			? "1 Room available to join"
			: `${count} Rooms available to join`,
	noRoomsAvailable:
		"No Rooms on the Hub yet. Create one with `/a2a create <room>`.",
	hubListingError: (detail: string) => `Could not list Rooms: ${detail}`,
	roomTitle: (room: string) => `Room · ${room}`,
	yourName: "Your name",
	status: "Status",
	menu: {
		join: (room: string) => `+ Join ${room}`,
		joinPicker: (count: number) => `+ Join a Room… (${count} available)`,
		chooseRoomToJoin: "Choose a Room to join",
		createAndJoin: "+ Create & join a Room",
		deletePicker: "Delete a Room…",
		chooseRoomToDelete: "Choose a Room to delete",
		viewHistory: "View recent history",
		rename: (self?: string) =>
			self ? `Change name (${self})` : "Join / reconnect",
		leave: (room: string) => `Leave ${room}`,
		back: "← Back to Rooms",
		close: "Close",
		askRoomName: "Name the new Room",
		askPeerName: (room: string) => `Your name in ${room}`,
		askJoinAfterCreate: (room: string) =>
			`Created Room ${code(room)}. Enter your name to join now, or leave blank to finish.`,
		noChanges: "No changes.",
		joinedAs: (room: string, peer: string) =>
			`Joined ${code(room)} as ${code(peer)}.`,
		createdOnly: (room: string) => `Created Room ${code(room)}.`,
		leftRoom: (room: string) => `Left ${code(room)}.`,
		leftAll: "Left every A2A Room.",
		notInRoom: (room: string) => `${code(room)} was not joined.`,
		notJoinedAny: "This session has not joined a Room.",
		joinFirst: "Join a Room first with `/a2a`.",
		deletedRoom: (room: string) => `Deleted Room ${code(room)}.`,
		roomNotFound: (room: string) => `Room not found: ${code(room)}.`,
		roomKept: "Room kept.",
		deleteQuestion: "Delete this A2A Room?",
		deleteDetail: (room: string) =>
			`Permanently delete Room **${code(room)}** and its entire message history? This cannot be undone.`,
		deleteApprove: "Delete Room",
		deleteReject: "Keep Room",
		deleteRequiresUi: "Room deletion requires a connected DSH user interface.",
	},
	approval: {
		question: "Approve sending this A2A message?",
		approve: "Approve and send",
		reject: "Reject",
		room: "Room",
		from: "From",
		to: "To",
		replyTo: "Reply to",
		attachments: "Attachments",
		message: "Message",
	},
	history: {
		heading: (room: string | undefined, count: number) =>
			room
				? `### History · ${code(room)} (${count})`
				: `### A2A History (${count})`,
		empty: (room?: string) =>
			room ? `No messages in ${code(room)} yet.` : "No messages yet.",
		replyTo: (ref: string) => `reply to ${code(ref)}`,
		verified: "✓ sender-confirmed",
		unsigned: "unsigned",
		attachments: "Attachments",
		cursors: (before?: string, after?: string) => {
			const parts: string[] = [];
			if (before) parts.push(`before: ${code(before)}`);
			if (after) parts.push(`after: ${code(after)}`);
			return parts.join(" · ");
		},
	},
	relay: {
		footer: (room: string, ref: string, approved: boolean) =>
			`Room ${code(room)} · Ref ${code(ref)} · ${approved ? "sender-confirmed" : "unsigned"} · Reply with ${code("a2a_message")} · Local permissions apply`,
	},
	tools: {
		noRooms: "Not joined to any A2A Room. The user can join with `/a2a`.",
		sent: (ref: string, recipients: readonly string[]) =>
			`Sent ${code(ref)} → ${recipients.map(code).join(", ")}`,
		sentNoRecipients: (ref: string) => `Sent ${code(ref)}`,
		replayed: (ref: string) => `Previously accepted ${code(ref)}; not resent.`,
		colRoom: "Room",
		colStatus: "Status",
		colSelf: "You",
		colPeers: "Online Peers",
	},
	rooms: {
		heading: "### Available A2A Rooms",
		joinedTag: "joined",
	},
	help: {
		heading: "### A2A Commands",
		colCommand: "Command",
		colDesc: "Description",
		rows: [
			["/a2a", "Open the interactive Room manager"],
			["/a2a status", "Show memberships, online peers, and delivery status"],
			["/a2a rooms", "List Rooms available on the Hub"],
			["/a2a join <room> <name>", "Join a Room or update your name in it"],
			["/a2a leave <room>", "Leave one Room (`leave-all` leaves every Room)"],
			["/a2a history [room]", "Show recent Room messages"],
			["/a2a create <room>", "Create a new Room"],
			["/a2a delete <room>", "Delete a Room (requires confirmation)"],
		] satisfies readonly (readonly [string, string])[],
	},
};

const zh: typeof en = {
	title: "A2A 房间",
	hub: "Hub",
	state: {
		connected: "已连接",
		connecting: "连接中",
		reconnecting: "重连中",
		disconnected: "已断开",
	},
	as: (name: string) => `身份 ${code(name)}`,
	peers: "在线成员",
	noPeers: "暂无其他在线成员",
	lastDelivery: "最近投递",
	error: "错误",
	notJoined: "当前会话尚未加入任何房间，输入 `/a2a` 选择或创建房间。",
	availableCount: (count: number) => `另有 ${count} 个可加入的房间`,
	noRoomsAvailable: "Hub 上暂无房间，可使用 `/a2a create <room>` 创建。",
	hubListingError: (detail: string) => `无法获取房间列表：${detail}`,
	roomTitle: (room: string) => `房间 · ${room}`,
	yourName: "当前名称",
	status: "状态",
	menu: {
		join: (room: string) => `+ 加入 ${room}`,
		joinPicker: (count: number) => `+ 加入房间…（${count} 个可选）`,
		chooseRoomToJoin: "选择要加入的房间",
		createAndJoin: "+ 创建并加入房间",
		deletePicker: "删除房间…",
		chooseRoomToDelete: "选择要删除的房间",
		viewHistory: "查看最近消息",
		rename: (self?: string) => (self ? `修改名称（${self}）` : "重新加入"),
		leave: (room: string) => `离开 ${room}`,
		back: "← 返回房间列表",
		close: "关闭",
		askRoomName: "输入新房间名称",
		askPeerName: (room: string) => `你在 ${room} 中的名称`,
		askJoinAfterCreate: (room: string) =>
			`已创建房间 ${code(room)}。输入名称即可立即加入，留空则仅创建。`,
		noChanges: "未做更改。",
		joinedAs: (room: string, peer: string) =>
			`已以 ${code(peer)} 身份加入 ${code(room)}。`,
		createdOnly: (room: string) => `已创建房间 ${code(room)}。`,
		leftRoom: (room: string) => `已离开 ${code(room)}。`,
		leftAll: "已离开所有 A2A 房间。",
		notInRoom: (room: string) => `当前未加入 ${code(room)}。`,
		notJoinedAny: "当前会话尚未加入任何房间。",
		joinFirst: "请先通过 `/a2a` 加入房间。",
		deletedRoom: (room: string) => `已删除房间 ${code(room)}。`,
		roomNotFound: (room: string) => `未找到房间：${code(room)}。`,
		roomKept: "已保留该房间。",
		deleteQuestion: "确认删除此 A2A 房间？",
		deleteDetail: (room: string) =>
			`永久删除房间 **${code(room)}** 及其全部历史消息？此操作无法撤销。`,
		deleteApprove: "删除房间",
		deleteReject: "保留房间",
		deleteRequiresUi: "删除房间需要已连接的 DSH 交互界面。",
	},
	approval: {
		question: "确认发送这条 A2A 消息？",
		approve: "批准并发送",
		reject: "拒绝",
		room: "房间",
		from: "发送者",
		to: "接收者",
		replyTo: "回复消息",
		attachments: "附件",
		message: "消息正文",
	},
	history: {
		heading: (room: string | undefined, count: number) =>
			room
				? `### 历史消息 · ${code(room)}（${count} 条）`
				: `### A2A 历史消息（${count} 条）`,
		empty: (room?: string) =>
			room ? `${code(room)} 暂无历史消息。` : "暂无历史消息。",
		replyTo: (ref: string) => `回复 ${code(ref)}`,
		verified: "✓ 发送方已确认",
		unsigned: "未签名",
		attachments: "附件",
		cursors: (before?: string, after?: string) => {
			const parts: string[] = [];
			if (before) parts.push(`before: ${code(before)}`);
			if (after) parts.push(`after: ${code(after)}`);
			return parts.join(" · ");
		},
	},
	relay: {
		footer: (room: string, ref: string, approved: boolean) =>
			`房间 ${code(room)} · 引用 ${code(ref)} · ${approved ? "发送方已确认" : "未签名"} · 请通过 ${code("a2a_message")} 回复 · 遵循本地权限策略`,
	},
	tools: {
		noRooms: "当前未加入任何 A2A 房间，用户可通过 `/a2a` 加入。",
		sent: (ref: string, recipients: readonly string[]) =>
			`已发送 ${code(ref)} → ${recipients.map(code).join("、")}`,
		sentNoRecipients: (ref: string) => `已发送 ${code(ref)}`,
		replayed: (ref: string) => `Hub 已接收过 ${code(ref)}，本次未重发。`,
		colRoom: "房间",
		colStatus: "状态",
		colSelf: "你的名称",
		colPeers: "在线成员",
	},
	rooms: {
		heading: "### Hub 可用房间",
		joinedTag: "已加入",
	},
	help: {
		heading: "### A2A 命令说明",
		colCommand: "命令",
		colDesc: "说明",
		rows: [
			["/a2a", "打开交互式房间管理面板"],
			["/a2a status", "查看已加入房间、在线成员与投递状态"],
			["/a2a rooms", "列出 Hub 上的可用房间"],
			["/a2a join <room> <name>", "加入房间，或更新当前名称"],
			["/a2a leave <room>", "离开指定房间（`leave-all` 离开全部）"],
			["/a2a history [room]", "查看房间最近消息"],
			["/a2a create <room>", "创建新房间"],
			["/a2a delete <room>", "删除房间（需弹窗确认）"],
		] satisfies readonly (readonly [string, string])[],
	},
};

const copyByLang: Record<A2aLanguage, typeof en> = { en, zh };

export function getUiCopy(lang: A2aLanguage): typeof en {
	return copyByLang[lang];
}

export function stateDot(state: RoomState): string {
	switch (state) {
		case "connected":
			return "●";
		case "connecting":
			return "◌";
		case "reconnecting":
			return "◐";
		case "disconnected":
			return "○";
	}
}

function code(value: string): string {
	const ticks = Math.max(
		1,
		...(value.match(/`+/g)?.map((match) => match.length + 1) ?? [1]),
	);
	const fence = "`".repeat(ticks);
	const padded =
		value.startsWith("`") || value.endsWith("`") ? ` ${value} ` : value;
	return `${fence}${padded}${fence}`;
}

function literalBody(text: string): string {
	const visible = text
		.replace(/\r\n?/g, "\n")
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
			character === "\n" ? character : escapeUnicode(character),
		);
	let ticks = 3;
	for (const match of visible.matchAll(/`{3,}/g))
		ticks = Math.max(ticks, match[0].length + 1);
	const fence = "`".repeat(ticks);
	return `${fence}text\n${visible}\n${fence}`;
}

function formatDelivery(delivery: DeliveryEvent): string {
	const status =
		delivery.status === "failed"
			? `${delivery.status} (${delivery.error})`
			: delivery.status;
	return `${code(delivery.to)} — ${status}`;
}

export function formatRoomOptionLabel(
	entry: RoomStatusEntry,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang];
	const dot = stateDot(entry.state);
	if (entry.state === "connected") {
		const meta: string[] = [];
		if (entry.self) meta.push(entry.self);
		if (entry.peers.length > 0)
			meta.push(
				lang === "zh"
					? `${entry.peers.length} 人在线`
					: `${entry.peers.length} ${entry.peers.length === 1 ? "peer" : "peers"}`,
			);
		return meta.length
			? `${dot} ${entry.room} (${meta.join(" · ")})`
			: `${dot} ${entry.room}`;
	}
	return `${dot} ${entry.room} (${copy.state[entry.state]})`;
}

export function formatStatusReport(
	hubUrl: string,
	entries: readonly RoomStatusEntry[],
	lang: A2aLanguage,
	options?: {
		availableCount?: number;
		listingError?: string;
		compact?: boolean;
	},
): string {
	const copy = copyByLang[lang];
	const lines: string[] = [];
	if (!options?.compact) lines.push(`### ${copy.title}`);
	lines.push(`**${copy.hub}:** ${code(hubUrl)}`);
	lines.push("");

	if (entries.length === 0) {
		lines.push(`*${copy.notJoined}*`);
	} else {
		for (const entry of entries) {
			const badge = `${stateDot(entry.state)} ${copy.state[entry.state]}`;
			const self = entry.self ? ` · ${copy.as(entry.self)}` : "";
			lines.push(`- **${entry.room}** · ${code(badge)}${self}`);
			if (entry.peers.length > 0) {
				lines.push(
					`  ${copy.peers}: ${entry.peers.map((peer) => code(peer)).join(", ")}`,
				);
			}
			if (entry.delivery) {
				lines.push(`  ${copy.lastDelivery}: ${formatDelivery(entry.delivery)}`);
			}
			if (entry.error) {
				lines.push(`  ${copy.error}: ${entry.error}`);
			}
		}
	}

	if (options?.listingError) {
		lines.push("", `> ${copy.hubListingError(options.listingError)}`);
	} else if (
		options?.availableCount !== undefined &&
		options.availableCount > 0
	) {
		lines.push("", `*${copy.availableCount(options.availableCount)}*`);
	}

	return lines.join("\n");
}

export function formatRoomDetail(
	hubUrl: string,
	entry: RoomStatusEntry,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang];
	const badge = `${stateDot(entry.state)} ${copy.state[entry.state]}`;
	const lines = [
		`- **${copy.hub}:** ${code(hubUrl)}`,
		`- **${copy.status}:** ${code(badge)}`,
	];
	if (entry.self) lines.push(`- **${copy.yourName}:** ${code(entry.self)}`);
	lines.push(
		`- **${copy.peers}:** ${entry.peers.length ? entry.peers.map(code).join(", ") : `*${copy.noPeers}*`}`,
	);
	if (entry.delivery) {
		lines.push(`- **${copy.lastDelivery}:** ${formatDelivery(entry.delivery)}`);
	}
	if (entry.error) {
		lines.push(`- **${copy.error}:** ${entry.error}`);
	}
	return lines.join("\n");
}

export function formatRoomsList(
	rooms: readonly RoomListItem[],
	joinedRooms: ReadonlySet<string>,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang];
	if (rooms.length === 0) return copy.noRoomsAvailable;
	const lines = [copy.rooms.heading, ""];
	for (const room of rooms) {
		const joined = joinedRooms.has(room.name);
		const dot = joined ? "●" : "○";
		const tag = joined ? ` · *${copy.rooms.joinedTag}*` : "";
		const display = room.displayName ? ` — ${room.displayName}` : "";
		lines.push(`- ${dot} **${room.name}**${display}${tag}`);
	}
	return lines.join("\n");
}

export function formatHelp(lang: A2aLanguage): string {
	const copy = copyByLang[lang];
	const rows = copy.help.rows.map(
		([cmd, desc]) => `| ${code(cmd)} | ${desc} |`,
	);
	return [
		copy.help.heading,
		"",
		`| ${copy.help.colCommand} | ${copy.help.colDesc} |`,
		"| --- | --- |",
		...rows,
	].join("\n");
}

export function formatHistoryTranscript(
	room: string | undefined,
	messages: readonly MessageSummary[],
	lang: A2aLanguage,
	cursors?: { before?: string; after?: string },
): string {
	const copy = copyByLang[lang];
	const cursorLine = cursors
		? copy.history.cursors(cursors.before, cursors.after)
		: "";
	if (messages.length === 0) {
		const empty = copy.history.empty(room);
		return cursorLine ? `${empty}\n\n${cursorLine}` : empty;
	}

	const blocks = messages.map((message) => {
		const meta = [
			`**${code(message.ref)}**`,
			`**${message.from}** → ${message.target.map(code).join(", ")}`,
		];
		if (message.replyTo)
			meta.push(`*${copy.history.replyTo(message.replyTo)}*`);
		if (message.senderApproval === "sender-confirmed")
			meta.push(`*${copy.history.verified}*`);

		const lines = [meta.join(" · "), "", literalBody(message.text)];
		if (message.attachments.length > 0) {
			lines.push(
				"",
				`📎 **${copy.history.attachments}:** ${message.attachments.map(({ name }) => code(name)).join(", ")}`,
			);
		}
		return lines.join("\n");
	});

	const parts = [
		copy.history.heading(room, messages.length),
		"",
		blocks.join("\n\n"),
	];
	if (cursorLine) parts.push("", cursorLine);
	return parts.join("\n");
}

export function formatInboundRelay(
	message: MessageSummary,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang];
	const approved = message.senderApproval === "sender-confirmed";
	const header = [
		`**A2A** · ${code(message.ref)}`,
		`**${message.from}** → ${message.target.map(code).join(", ")}`,
	];
	if (message.replyTo)
		header.push(`*${copy.history.replyTo(message.replyTo)}*`);
	if (approved) header.push(`*${copy.history.verified}*`);

	const lines = [header.join(" · "), "", literalBody(message.text)];
	if (message.attachments.length > 0) {
		lines.push(
			"",
			`📎 **${copy.history.attachments}:** ${message.attachments.map(({ name }) => code(name)).join(", ")}`,
		);
	}
	lines.push("", copy.relay.footer(message.room, message.ref, approved));
	return lines.join("\n");
}

export function formatSendApprovalDetail(
	preview: SendApprovalPreview,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang].approval;
	const lines = [
		`- **${copy.room}:** ${code(preview.room)}`,
		`- **${copy.from}:** ${code(preview.from)}`,
		`- **${copy.to}:** ${preview.target.map(code).join(", ")}`,
	];
	if (preview.replyTo)
		lines.push(`- **${copy.replyTo}:** ${code(preview.replyTo)}`);
	if (preview.attachments.length > 0) {
		lines.push(
			`- **${copy.attachments}:** ${preview.attachments.map(({ name }) => code(name)).join(", ")}`,
		);
	}
	lines.push("", `**${copy.message}:**`, "", literalBody(preview.text));
	return lines.join("\n");
}

export function formatPeersToolOutput(
	entries: readonly RoomStatusEntry[],
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang];
	if (entries.length === 0) return copy.tools.noRooms;
	const rows = entries.map((entry) => {
		const status = `${stateDot(entry.state)} ${copy.state[entry.state]}${entry.error ? ` (${entry.error})` : ""}`;
		const self = entry.self ? code(entry.self) : "—";
		const peers = entry.peers.length ? entry.peers.map(code).join(", ") : "—";
		return `| ${code(entry.room)} | ${status} | ${self} | ${peers} |`;
	});
	return [
		`| ${copy.tools.colRoom} | ${copy.tools.colStatus} | ${copy.tools.colSelf} | ${copy.tools.colPeers} |`,
		"| --- | --- | --- | --- |",
		...rows,
	].join("\n");
}

export function formatMessageToolOutput(
	result: SendResultSummary,
	lang: A2aLanguage,
): string {
	const copy = copyByLang[lang].tools;
	if (result.replayed) return copy.replayed(result.ref);
	if (result.recipients && result.recipients.length > 0)
		return copy.sent(result.ref, result.recipients);
	return copy.sentNoRecipients(result.ref);
}
