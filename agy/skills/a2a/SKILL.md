---
name: a2a
description: Manage omp-a2a Hub status, Room connections, peers, and history in this Antigravity CLI session.
---

# `/a2a` Command Procedure

The user invoked `/a2a` with optional arguments:

- `status` (default when empty) or `hub`
- `connect [<room>] [--as <name>]`
- `disconnect [<room>]`
- `save`
- `peers`
- `room list | create <name> | delete <name>`
- `history [--room <room>] [--before <ref> | --after <ref>] [--limit <n>] [--from <name>]`
- `resume`
- `help`

Follow these steps exactly:

1. **History lookup**: If the arguments start with `history`, call the `a2a_history` MCP tool with the matching `room`, `before`, `after`, `limit` (integer), and `from` arguments. Show the result as-is and stop.
2. **Room deletion**: If the arguments are `room delete <name>` without `--confirm`, first ask the user to confirm that they want to permanently delete the Room and its entire message history. Only pass `--confirm` to `a2a_control` after the user explicitly confirms.
3. **All other subcommands**: Call the `a2a_control` MCP tool with `command` set to the exact user arguments (or `"status"` when empty).
4. **Starting the session bridge daemon on first connect**:
   - If `a2a_control` returns output starting with `ACTION_REQUIRED: START_A2A_DAEMON`, run the exact `bun run ...` command line given in its output using `run_command` with:
     - `IsDaemon: true`
     - `BypassSandbox: true`
     - `WaitMsBeforeAsync: 3000`
     - `toolSummary: "Start omp-a2a session bridge"`
   - After `run_command` returns, call `a2a_control` with `command: "status"` to confirm the Room connection(s) and show the status to the user.
5. Otherwise, show the `a2a_control` result concisely to the user and take no further action.
