import assert from "node:assert/strict";
import { test } from "node:test";
import {
	formatHelp,
	formatHistoryTranscript,
	formatInboundRelay,
	formatMessageToolOutput,
	formatPeersToolOutput,
	formatRoomDetail,
	formatRoomOptionLabel,
	formatRoomsList,
	formatSendApprovalDetail,
	formatStatusReport,
} from "../src/ui";

test("formatStatusReport renders clean Markdown with status indicators", () => {
	const text = formatStatusReport(
		"http://127.0.0.1:4173",
		[
			{
				room: "alpha",
				state: "connected",
				self: "dsh",
				peers: ["omp", "teammate"],
				delivery: { messageId: "m1", to: "omp", status: "delivered" },
			},
		],
		"en",
		{ availableCount: 2 },
	);
	assert.match(text, /### A2A Rooms/);
	assert.match(text, /\*\*alpha\*\* · `● Connected` · as `dsh`/);
	assert.match(text, /Peers: `omp`, `teammate`/);
	assert.match(text, /Last delivery: `omp` — delivered/);
	assert.match(text, /2 Rooms available to join/);
});

test("formatSendApprovalDetail shows Markdown and formatting controls as literal message text", () => {
	const detail = formatSendApprovalDetail(
		{
			room: "alpha",
			from: "dsh",
			target: ["omp", "teammate"],
			replyTo: "alpha#1",
			attachments: [{ name: "report.bin" }],
			text: "First line\n```\n[Second line](https://example.invalid)\u202e",
		},
		"zh",
	);
	assert.doesNotMatch(detail, /"text":/);
	assert.match(detail, /- \*\*房间:\*\* `alpha`/);
	assert.match(detail, /- \*\*附件:\*\* `report\.bin`/);
	assert.ok(
		detail.endsWith(
			"````text\nFirst line\n```\n[Second line](https://example.invalid)\\u202e\n````",
		),
	);
});

test("formatInboundRelay keeps message body readable without raw JSON escaping", () => {
	const relay = formatInboundRelay(
		{
			room: "alpha",
			ref: "alpha#3",
			from: "omp",
			target: ["@all"],
			replyTo: "alpha#2",
			senderApproval: "sender-confirmed",
			attachments: [{ name: "notes.md" }],
			text: "Hello\nWorld",
		},
		"en",
	);
	assert.doesNotMatch(relay, /"metadata":/);
	assert.match(relay, /\*\*A2A\*\* · `alpha#3` · \*\*omp\*\* → `@all`/);
	assert.ok(relay.includes("```text\nHello\nWorld\n```\n\n📎"));
	assert.match(relay, /📎 \*\*Attachments:\*\* `notes\.md`/);
	assert.match(relay, /Reply with `a2a_message`/);
});

test("formatHistoryTranscript, tools, rooms, and help produce structured Markdown", () => {
	const history = formatHistoryTranscript(
		"alpha",
		[
			{
				room: "alpha",
				ref: "alpha#1",
				from: "omp",
				target: ["@all"],
				replyTo: null,
				senderApproval: "unsigned",
				attachments: [],
				text: "line 1\nline 2",
			},
		],
		"en",
		{ before: "alpha#1", after: "alpha#1" },
	);
	assert.match(history, /### History · `alpha` \(1\)/);
	assert.ok(history.includes("```text\nline 1\nline 2\n```"));
	assert.match(history, /before: `alpha#1`/);
	assert.doesNotMatch(history, /<\/?sub>/);
	const filteredPage = formatHistoryTranscript("alpha", [], "en", {
		before: "alpha#1",
		after: "alpha#2",
	});
	assert.match(filteredPage, /before: `alpha#1` · after: `alpha#2`/);

	const peersTable = formatPeersToolOutput(
		[{ room: "alpha", state: "connected", self: "dsh", peers: ["omp"] }],
		"en",
	);
	assert.match(peersTable, /\| `alpha` \| ● Connected \| `dsh` \| `omp` \|/);

	assert.equal(
		formatMessageToolOutput(
			{ ref: "alpha#2", replayed: false, recipients: ["omp"] },
			"en",
		),
		"Sent `alpha#2` → `omp`",
	);
	assert.equal(
		formatMessageToolOutput({ ref: "alpha#2", replayed: true }, "en"),
		"Previously accepted `alpha#2`; not resent.",
	);

	const rooms = formatRoomsList(
		[{ name: "alpha", displayName: "Main" }, { name: "beta" }],
		new Set(["alpha"]),
		"en",
	);
	assert.match(rooms, /- ● \*\*alpha\*\* — Main · \*joined\*/);
	assert.match(rooms, /- ○ \*\*beta\*\*/);

	assert.match(formatHelp("zh"), /\| 命令 \| 说明 \|/);
	assert.equal(
		formatRoomOptionLabel(
			{ room: "alpha", state: "connected", self: "dsh", peers: ["omp"] },
			"en",
		),
		"● alpha (dsh · 1 peer)",
	);
	assert.match(
		formatRoomDetail(
			"http://127.0.0.1:4173",
			{ room: "alpha", state: "connected", self: "dsh", peers: [] },
			"en",
		),
		/No other peers online/,
	);
});
