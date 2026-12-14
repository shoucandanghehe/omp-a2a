#!/usr/bin/env bun
import { type AgyHookInput, handleAgyHook } from "./hook";
import { resolveAgyStateRoot } from "./paths";

try {
	const raw = await Bun.stdin.text();
	const payload = raw.trim() ? (JSON.parse(raw) as AgyHookInput) : {};
	const output = await handleAgyHook(payload, {
		stateRoot: resolveAgyStateRoot(),
	});
	process.stdout.write(`${JSON.stringify(output)}\n`);
} catch {
	process.stdout.write("{}\n");
}
