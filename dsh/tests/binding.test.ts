import assert from "node:assert/strict";
import { test } from "node:test";
import { validateConfig } from "../src/config";

const hubUrl = "http://127.0.0.1:4173";

test("interactive configuration requires only a credential-free Hub; startup join requires an exact target", () => {
	assert.deepEqual(validateConfig({ hubUrl: `${hubUrl}/` }), { hubUrl });
	assert.deepEqual(validateConfig({ hubUrl, language: "zh" }), {
		hubUrl,
		language: "zh",
	});
	assert.throws(
		() => validateConfig({ hubUrl, language: "fr" as "en" }),
		/language/,
	);
	assert.throws(
		() => validateConfig({ hubUrl, sessionId: "" }),
		/exact sessionId/,
	);
	assert.throws(
		() => validateConfig({ hubUrl, sessionId: "chosen", room: "team" }),
		/peer name/,
	);
	assert.throws(
		() => validateConfig({ hubUrl: "http://secret@example.com/" }),
		/without credentials/,
	);
	assert.throws(
		() => validateConfig({ hubUrl, allowedPeers: ["@all"] }),
		/explicit peer names/,
	);
	assert.deepEqual(
		validateConfig({ hubUrl, sessionId: "chosen", room: "team", name: "dsh" }),
		{
			hubUrl,
			sessionId: "chosen",
			room: "team",
			name: "dsh",
		},
	);
});
