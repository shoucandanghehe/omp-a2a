import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type as omptype } from "@oh-my-pi/omptype";
import { parseWithSchema } from "../config-document";
import { a2aRoot } from "../paths";

const globalHubConfigSchema = omptype({
	hubUrl: omptype("string")
		.pipe((value) => value.trim())
		.narrow(
			(value, context) =>
				value.length > 0 || context.mustBe("a non-blank string"),
		),
	"+": "reject",
});

/** Resolve the explicit or first configured Hub URL without contacting it. */
export function resolveHubUrl(options?: {
	hubUrl?: string;
	home?: string;
}): string {
	let hubUrl = options?.hubUrl?.trim();
	if (!hubUrl) {
		const home = options?.home ?? os.homedir();
		for (const name of ["config.yml", "config.yaml", "config.json"]) {
			const file = path.join(a2aRoot(home), name);
			if (!fs.existsSync(file)) continue;
			hubUrl = parseWithSchema(file, globalHubConfigSchema, {
				label: "Hub config",
			}).hubUrl;
			break;
		}
	}
	if (!hubUrl) {
		throw new Error(
			"A2A Hub URL is not configured; set hubUrl in the Room or global A2A config",
		);
	}
	return hubUrl.replace(/\/+$/, "");
}
