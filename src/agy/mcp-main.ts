#!/usr/bin/env bun
import * as path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AgyMcpBridge } from "./mcp";
import { resolveAgyStateRoot } from "./paths";

const pluginRoot =
	process.env.PLUGIN_ROOT?.trim() || path.resolve(import.meta.dir, "../../agy");

const bridge = new AgyMcpBridge({
	pluginRoot,
	stateRoot: resolveAgyStateRoot(),
	defaultCwd: process.cwd(),
	nameOverride: process.env.A2A_NAME?.trim() || undefined,
	log: (line) => console.error(line),
});

const transport = new StdioServerTransport();
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
await bridge.server.connect(transport);
