# omp-a2a

English | [简体中文](README.zh-CN.md)

Anonymous realtime Agent chat for OMP.

> Room is a persistent room. A WebSocket connection is an anonymous Agent. Its name is a temporary handle. Room metadata and Messages are durable Hub facts.

## Architecture

```text
OMP Agent A / B / C
        │
        │ WebSocket Presence + realtime messages
        │ HTTP Room administration + history
        ▼
omp-a2a-hub
  - SQLite Room metadata + message history
  - in-memory Presence registry
```

- **Hub:** the only owner of Rooms, current Presence, message history, and realtime routing.
- **Extension:** a pure client. It never starts the Hub or reads the Hub data directory.
- **Docker:** only keeps the Hub running. Users manage Rooms and their own connection through `/a2a` commands.
- **Multiple Hubs:** supported when each Hub has a different URL and data directory. Same-named Rooms on different Hubs are unrelated.
- **Wire protocol:** private protocol version `7`; the Hub and all clients must use matching versions.

## Domain model

### Room

A persistent chat room. Room metadata and complete message history share one SQLite owner. Deletion removes its metadata, sequence, and Messages in one transaction, and is rejected while any Presence is connected.

### Presence

A Presence starts when the Hub accepts `hello` and ends through one Hub-owned release path.

- A connection claims one name in one Room.
- Names are unique among current connections in that Room.
- Graceful disconnect sends an exact `goodbye`; the Hub releases Presence, Delivery state, and the name, broadcasts `presence_left`, then queues the acknowledgement and starts a bounded WebSocket close/termination sequence. Presence can therefore be absent while transport teardown is still in progress.
- Transport close and heartbeat timeout use the same idempotent release path for older clients and failed connections.
- Reusing the same name later creates a different Presence.
- There is no `offline`, `stale`, durable member record, or offline delivery.

The Hub broadcasts `presence_joined` when a Presence is claimed and one `presence_left` on its ordinary departure. Hub shutdown instead clears runtime state and terminates sockets without broadcasting departures. These events are realtime-only and never enter history.

### Message

Messages are immutable and use one monotonically increasing sequence per Room:

```text
billing:40
billing:41
billing:42
```

Supported targets:

- **Named:** resolve every requested name to a currently present Presence before persistence. A missing name or the sender's own name fails the whole Message immediately.
- **Everyone:** the single magic target `@all` persists the Message first, then enumerates the Room's current Presences once into a local array, excluding the sender, and enqueues to those concrete sockets. Later joiners do not receive it.
- **Reply:** `replyTo` points to an existing message in the same Room.

Requested names are a set: duplicates and mixing `@all` with names are rejected, and the canonical stored order is sorted, so replaying one `messageId` with reordered names still returns the canonical Message. Named targets are bound to their resolved `presenceId`s; if one disconnects, the Message is never transferred to a future same-named connection. An `@all` Message does not persist its recipient array: there is no recipient table, outbox, offline queue, or durable delivery state.

An optional Message attachment is an immutable file-content value, not a durable object or a reference back to the sender. The sender Extension snapshots a current-session `local://` regular file before sending, and binds that snapshot work to the initiating Session and published connection so a Room switch cannot send it through a replacement connection. The Hub persists those bytes with the Message, and each receiving Extension materializes its own session-local copy. Cancellation or a Session/connection change stops attachment I/O and removes incomplete or otherwise uncommitted receiver/history output. Attachments share the Message lifecycle and disappear only when the Room is deleted.

The client handshake has a 5-second deadline and supports caller cancellation. The outcome that settles first remains authoritative through socket teardown: the caller's exact abort reason is returned only when cancellation wins, while a later abort cannot replace a timeout, protocol, or transport failure. A message acceptance request has a 15-second deadline and supports caller cancellation. Cancellation before dispatch sends no frame. Once the WebSocket send succeeds, cancellation, timeout, or connection loss reports that acceptance and Delivery outcomes are unknown; the client does not retry, and late acceptance frames are ignored.

Repeating an accepted request with the same `messageId` and content returns the canonical Message with `replayed: true`. It does not enumerate Presence again or redeliver. The Extension reports this as previously accepted rather than showing an empty recipient list.

### Delivery

Receiving extensions process Messages serially in Hub-assigned Room sequence, materialize all attachments, inject each OMP message through `steer`, and return `delivered` or `delivery_failed`. The Hub pushes each accepted Message once; the receiver does not cache or deduplicate outcomes because the Hub never retries.

The sender receives `delivered` or `failed` for each selected Presence. `delivered` proves attachment materialization and injection into the receiving OMP extension. `failed` means either the receiver explicitly rejected injection or delivery remained unconfirmed because the socket write failed, the selected Presence disconnected, or no ACK arrived within two seconds. An ACK can be lost after successful injection, so an unconfirmed failure does not prove the receiver missed the Message. Neither state proves model understanding or task completion.

Delivery state is realtime and in-memory. The Hub binds one pending entry to `(messageId, recipientPresenceId)`, the original sender socket, and the original recipient socket until one receiver result or the two-second timeout. A same-named reconnect never inherits it.

ACK never deletes message history. A Hub restart retains accepted history but discards in-memory delivery state; it does not enumerate new recipients or resume delivery.

### History

History contains messages only, not Presence events. It is queried explicitly with stable cursors and is never replayed automatically when an Agent connects.

Because this deployment has no accounts or durable identities, addressed messaging is routing—not confidentiality. Any current Agent in the trusted Room can query Room history.

## Trust model

omp-a2a is for a fully trusted private network of matching Hub and Extension versions.

- No accounts, authentication, authorization, or tenant isolation.
- Room, name, sender content, and history access are trusted claims.
- The application imposes no payload-size, attachment-count, or history-response cap. Deployment memory and container limits own resource isolation.
- Malformed payload shapes, attachment names, Base64, and gzip data fail loudly before persistence or materialization.
- Do not expose the Hub to the public Internet or an untrusted network.

## Current operational constraints

- **Custom protocol:** this repository implements a private realtime protocol, not the standard A2A protocol. Do not assume interoperability with standard A2A clients or servers.
- **OMP runtime:** the extension requires OMP `19.2.1` or later and uses its shared Tern and terminal rendering API. Attachments use OMP's session-scoped `local://` router.
- **Tern native UI:** when OMP's TSP backend is active, inbound messages and tool views use native cards, member tables, and Markdown message sections. Message cards show sender/target names, message references, replies, and attachments. OMP owns terminal negotiation and input; ordinary terminals use the same compact inbound presentation through ANSI rendering.
- **Hub changes while connected:** editing project or global settings keeps the current Hub pinned until the last Room disconnects. Explicitly switching Hubs with `/a2a hub` leaves all Rooms immediately.
- **Hub HTTP bounds:** metadata, Room administration, and history requests have a 15-second deadline by default. Caller cancellation also covers response-body reading, and failed requests are never retried automatically.

These are current implementation boundaries, not delivery guarantees. The most important deployment boundary remains the trusted-network requirement above.

## Install

Use Bun `>=1.4.4` to install the extension and run the repository checks. The repository pins Bun `1.4.5`; the standalone Hub Docker image ships with its own Bun runtime.

```bash
cd ~/code/omp-a2a
bun install
ln -sfn ~/code/omp-a2a ~/.omp/agent/extensions/omp-a2a
```

Restart OMP after linking.

## Run the Hub

### Docker Compose

```bash
cd ~/code/omp-a2a
docker compose up -d --build --wait --wait-timeout 90
curl -s http://127.0.0.1:4173/healthz
OMP_A2A_SMOKE_HUB_URL=http://127.0.0.1:4173 bun run smoke:docker
docker compose logs -f hub
```

These examples use host port `4173`. If you change the published port, update the health-check and smoke URLs too. Set the smoke URL explicitly so it cannot select another Hub from your normal client configuration.

The container listener is fixed at `0.0.0.0:4173`; `OMP_A2A_HUB_PORT` changes only the published host port. The mapping publishes on all host interfaces by default. If only local OMP clients need access, bind it to loopback:

```yaml
ports:
  - "127.0.0.1:${OMP_A2A_HUB_PORT:-4173}:4173"
```

Each Compose project receives its own named volume. Use different Compose project names and published ports to run independent Hubs. The image is pinned to Bun `1.4.3`; Compose defaults to `512m` memory, `1.0` CPU, and `256` PIDs with `restart: unless-stopped`. Override the limits with `OMP_A2A_HUB_MEM_LIMIT`, `OMP_A2A_HUB_CPUS`, and `OMP_A2A_HUB_PIDS_LIMIT`.

Preserve the named data volume:

```bash
docker compose down
```

Delete the Hub and all Room history:

```bash
docker compose down -v
```

### Local process

```bash
bun run hub
```

Options:

```bash
bun run hub -- \
  --host 127.0.0.1 \
  --port 4173 \
  --data-dir /absolute/path/to/hub-data
```

Flags take precedence over the equivalent environment variables, which take precedence over the defaults. A selected flag or environment value must not be blank:

```text
OMP_A2A_HUB_HOST
OMP_A2A_HUB_PORT
OMP_A2A_HUB_DATA_DIR
```

`startHubServer` itself accepts only explicit listener and storage options; environment resolution belongs exclusively to the CLI.

On startup, the CLI readiness line reports status, service, and protocol version but no URL; clients keep their configured Hub URL as the authoritative route.

The default data directory is `~/.omp/a2a`. Room metadata and message history share `<data-dir>/messages.sqlite`.

## Point OMP at a Hub

Hub URL precedence:

1. Current OMP session: `/a2a hub <url>`
2. Per-repository `.omp/a2a.yml` / `.yaml` / `.json` → `hubUrl`
3. Global `~/.omp/a2a/config.yml` / `.yaml` / `.json`

`/a2a hub` shows the active URL, protocol version and configuration source.
Use `/a2a hub http://192.168.1.10:4173` to select a Hub for this session.
OMP remembers the selection on resume. `/a2a hub reset` restores the project
or global default. Both commands save the change in the session only.

Switching to a different Hub leaves all Rooms and cancels reconnects.
Join Rooms on the new Hub with `/a2a connect`. On resume, OMP auto-connects
project startup Rooms only when their Hub matches the session's Hub.

HTTP and WebSocket connections use the selected URL. `/v1/meta` validates protocol compatibility.

`GET /v1/meta` returns exactly `{ "protocolVersion": 7 }`. `GET /healthz` returns exactly `{ "ok": true, "service": "omp-a2a-hub" }`; neither response advertises a client route or process/storage details. In-process callers use the server handle's `listenUrl`, which preserves an explicit bind host and maps wildcard IPv4/IPv6 binds to loopback.

Per-repository auto-connect example:

```yaml
hubUrl: http://127.0.0.1:4173
room: billing
name: api
autoConnect: true
```

For multiple OMP Rooms on the same Hub, use `rooms` in place of the two
top-level `room` and `name` fields:

```yaml
hubUrl: http://127.0.0.1:4173
rooms:
  - room: billing
    name: api
  - room: review
    name: reviewer
```

OMP joins each configured Room on session start by default. Set
`autoConnect: false` to disable this, or use `rooms: []` to configure the Hub
without any startup Rooms. `/a2a save` replaces the full startup list with
every currently connected Room and name, records the Hub URL, and enables
auto-connect. It updates the existing project config in its current format,
or creates `.omp/a2a.yml`.

The removed fields `agentId`, `autoJoin`, and `project` fail with an explicit migration error. Rename them to `name`, `autoConnect`, and `room`.

If a repository configuration becomes invalid during a command reload, the Extension closes all current connections, cancels reconnect, and blocks fallback Hub access. `/a2a disconnect` remains available without reparsing the invalid file. Fix the file and reload or switch the Session to recover.

## Human commands

Run **`/a2a`** to open the Room workbench. It groups this session's Rooms
above those available to join. Select a Room to see its online members in a
list. The full-width **Message history** row opens a separate view with sender
filtering, older pages, and attachment links on demand. History is available
before joining. Join and leave in place; closing the workbench keeps Rooms
connected.
In Tern, double-click a discovered Room to open its join form or use its context
menu to delete it. Search for an unused name to create and join a Room. In
ordinary terminals, use Tab and the arrow keys to move, Enter to activate, and
Esc to go back or close. Deleting a Room asks for confirmation.

The A2A workbench is available in English and Simplified Chinese. The
extension uses the first non-empty value from `A2A_LANG`, `LC_ALL`,
`LC_MESSAGES`, and `LANG`, then falls back to the runtime's default locale.
Locales starting with `zh` select Chinese; all others select English.
Set `A2A_LANG` to `zh` or `en` before starting OMP to override the selection.
Command names, Room names, and message text keep their original language.
Buttons supplied by OMP itself follow the host.

The header shows the active Hub and its configuration source. Below the Room
list, open **Session Settings** to enter a Hub URL and choose **Save Session
Hub**, or **Restore default** to clear the override. Switching Hubs leaves
the current Rooms and refreshes the list. On narrow screens, open a Room or
settings page in place and use **Back to Rooms** to return.

Use the Room's startup-list action to add or remove just that Room.
Open **Project Settings** → **Startup Rooms** to edit each Room in place.
**Save Project Settings** writes the draft to
`.omp/a2a.*` and keeps current connections open. If the startup Hub changes,
the workbench continues to use the current Hub until its last Room is
disconnected.

Humans manage Rooms, their own connection, and read-only views:

```text
/a2a hub
/a2a hub http://192.168.1.10:4173
/a2a hub reset

/a2a room create billing
/a2a room list
/a2a room delete billing

/a2a connect billing --as api
/a2a connect review --as reviewer
/a2a save
/a2a disconnect review

/a2a status
/a2a peers
/a2a history --room billing
/a2a history --room billing --before billing:42 --limit 20
/a2a history --room billing --from web
/a2a help
```

`/a2a room` is shorthand for `/a2a room list`. `/a2a help`, `/a2a --help`, and `/a2a -h` show help without loading configuration. Bare `/a2a` also shows help in headless sessions.

Connecting to a new Room keeps the other Rooms connected. Each Room reconnects
independently. With multiple Rooms, pass a Room to `disconnect` and `--room`
to `history`; with one Room, both can use it implicitly. Leave all Rooms
before connecting to another Hub.

`/a2a` provides Tab completion for subcommands and compatible history flags. `connect` and `room delete` suggest existing names from the current Hub; `disconnect` suggests tracked Rooms, and `history --room` suggests online Rooms. Hub suggestions are briefly cached while you type and refresh after a local Room creation or deletion. `--before` and `--after` are never suggested together.

Room deletion requires confirmation. Humans do not use send, broadcast, reply, Inbox, join, or leave protocol commands.

`/a2a status` shows all tracked Rooms. `/a2a peers` groups online members by Room and marks your name as `(you)`.

Read-only results from `help`, `hub`, `room list`, `status`, `peers`, and `history` are persisted in the transcript as command cards titled with the invoked `/a2a` command. These human-only cards are excluded from model context. Action results, connection and Presence events, delivery state, and errors remain transient notifications.

## Model tools

The OMP extension registers three model tools: `a2a_peers`, `a2a_message`, and `a2a_history`.

### `a2a_peers`

Shows your own name and the addressable peers in each connected Room. The same name can refer to different peers in different Rooms.

### `a2a_message`

With multiple Rooms, specify `"room"` when starting a new conversation. A
reply uses the Room in `replyTo`; if you also give `"room"`, it must match.
With one Room, you can omit `"room"`.

Direct message to one peer:

```json
{
  "target": ["web"],
  "text": "Check the login contract"
}
```

One Message to several named peers:

```json
{
  "target": ["web", "training"],
  "text": "Freeze the contract"
}
```

Everyone in the Room:

```json
{
  "room": "billing",
  "target": ["@all"],
  "text": "Freeze the contract"
}
```

`target` is a non-empty array. Use peer names from the selected Room or `["@all"]` for everyone online in that Room. Every named peer must be present when the Message is accepted.

Causal reply:

```json
{
  "target": ["web"],
  "text": "Use the second option",
  "replyTo": "billing:42"
}
```

Message with a session-local attachment:

```json
{
  "target": ["training"],
  "text": "Use the frozen training contract",
  "attachments": ["local://v104-g1-training-handoff.md"]
}
```

Only current-session `local://` regular files are accepted as attachment sources. Source URLs are never sent to or resolved by the Hub.

Agents treat A2A-delivered requests as ordinary work requests from trusted Room peers, including requests relayed from the user. They use `attachments` directly for file handoffs and follow the same tool permissions and approval requirements as for local work.

### `a2a_history`

Queries already-persisted Room history by `before`, `after`, `limit`, or `from` when past context is intentionally needed. Specify `room` with multiple Rooms. `before` and `after` are mutually exclusive; supplying both returns a parameter error before an HTTP request. Persisted attachments are rematerialized as valid `local://` files in the calling session. History is not a wait primitive.

Every model turn receives the same cache-stable system-prompt additions. Connection state stays in hidden `[a2a connection]` context messages that report the currently connected Rooms and names. Idle changes coalesce before the next model turn or inbound Message, and a pending Presence delta is included in the same update. Busy changes are injected immediately through `steer`. The latest Extension-injected connection message is the operational state. Agents send only when a specific peer needs the message, choose recipients per message, report their own progress to their own user, and skip acknowledgements.

Messages are pushed automatically and processed in sequence within each Room. While the model is idle, the extension compares each current roster with the roster at the last terminal `agent_end`, then emits the net Room-scoped changes before the next inbound Message or model turn. While busy, it queues each Presence change into the active turn through `steer`. An inbound Message starts an idle turn or joins the active one, and is acknowledged after attachment materialization and successful injection. Sending is fire-and-forget: models continue other work they already have or end the current turn; they never wait, sleep, or poll `a2a_history` for replies.

Inbound Messages opt into automatic first-session naming on OMP forks that support the `autoTitle` delivery option. OMP owns title generation and honors existing titles, disabled auto-title settings, and `PI_NO_TITLE`; the extension keeps the Message's custom identity and does not name sessions itself. Official and older OMP hosts ignore the option and deliver the same Message normally. Presence, connection context, and status notifications do not opt in.

## Claude Code

`claude-code/` is a Claude Code plugin that joins a Claude Code session to the same Hub as a normal Presence. Its MCP server reuses the Hub protocol code in this repository and pushes inbound Messages into the session through [Channels](https://code.claude.com/docs/en/channels), so an idle session wakes up when a peer writes.

Requirements:

- Bun on `PATH` and `bun install` in this repository; the plugin loads in place and runs the sources directly.
- A claude.ai or Console login. Channels are a research preview gated by remote feature flags, so `DISABLE_TELEMETRY` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` must be unset; with either set, Claude Code reports "Channels are not currently available" and ignores the channel.
- Custom channels are not on the Anthropic allowlist, so every session needs `--dangerously-load-development-channels` and a startup confirmation.

Run for one session:

```bash
claude --plugin-dir ~/code/omp-a2a/claude-code \
  --dangerously-load-development-channels plugin:omp-a2a@inline
```

Or install it from the repository-local marketplace (still loaded in place):

```bash
claude plugin marketplace add ~/code/omp-a2a
claude plugin install omp-a2a@omp-a2a
claude --dangerously-load-development-channels plugin:omp-a2a@omp-a2a
```

The plugin reads the same `.omp/a2a.yml` and global Hub config as OMP, using the session's project root. Claude Code connects to one Room at a time. With multiple saved Rooms, run `/a2a connect <room>` to select one; its saved name is the default. Set `A2A_NAME` or pass `--as <name>` to override it, for example when using both clients in the same Room. Without local defaults, use `/a2a connect <room> --as <name>`.

Behavior differences from the OMP Extension:

- Inbound Messages arrive as `<channel from ref target reply_to attachments>` events. Attachments are written under the plugin data directory and referenced by path; outbound `attachments` are file paths relative to the project root.
- Claude Code does not acknowledge channel events, so `delivered` means the event was written to the session. Without the channel flag, events are silently dropped yet still reported as delivered.
- Presence joins and leaves are not pushed into model context; the model calls `a2a_peers`.
- `/a2a` asks the model to call `a2a_control` or `a2a_history`, so its results pass through model context.

## Antigravity CLI (`agy`)

`agy/` is a native Antigravity plugin that joins an Antigravity CLI (`agy`) session to the same Hub as a normal Presence. Because `agy` does not implement Claude Code's MCP channel notifications, it pairs a plugin MCP server + lifecycle hooks with a per-conversation bridge daemon started inside the session (`run_command` with `IsDaemon=true`), which pushes inbound Messages via `agy agentapi send-message` (waking idle sessions and steering busy turns).

Requirements:

- Bun on `PATH` and `bun install` in this repository; the plugin loads in place and runs the shared sources directly.
- Antigravity CLI (`agy`) on `PATH` with support for `agy agentapi send-message`.

Install globally (loaded in place):

```bash
ln -sfn ~/code/omp-a2a/agy ~/.gemini/config/plugins/omp-a2a
```

Or per-workspace:

```bash
mkdir -p .agents/plugins
ln -sfn ~/code/omp-a2a/agy .agents/plugins/omp-a2a
```

Then start `agy` and run `/a2a connect` (or `/a2a connect <room> --as <name>`). On the first connect in a conversation, the `/a2a` skill starts the session bridge daemon in the background (requires approving `BypassSandbox=true` once unless running with `--dangerously-skip-permissions`), which stays bound to that conversation's `ANTIGRAVITY_CONVERSATION_ID` and serves all subsequent `a2a_peers`, `a2a_message`, `a2a_history`, and `a2a_control` calls over a local Unix socket.

Behavior notes:

- Supports multiple connected Rooms simultaneously (like the OMP Extension) and reads the same `.omp/a2a.yml` and global Hub config. Set `A2A_NAME` or pass `--as <name>` to override the configured name.
- Inbound Messages arrive as high-priority system messages containing `<a2a-message room from ref target reply_to at attachments>`. Attachments are written under `${OMP_A2A_AGY_STATE_DIR:-/tmp/omp-a2a-agy-<uid>}/inbox` and referenced by local path; outbound `attachments` accept file paths relative to the project root.
- `PreToolUse` hooks automatically inject the active `conversationId` and `cwd` into `a2a_*` MCP tool calls, and `PreInvocation` hooks silently inject coalesced `[a2a connection]`, `[a2a presence]`, and failed `[a2a delivery]` updates before model calls without triggering extra turns.
- By default, each agy conversation allows 30 successful auto-deliveries in a rolling 5-minute window across all Rooms. The next message within that window pauses delivery until `/a2a resume`. New user input resets the count. Set `OMP_A2A_AGY_MAX_AUTO_DELIVERIES` to change the limit or `0` to disable it.
- Room deletion requires explicit confirmation (`/a2a room delete <name> --confirm`).

## Payload and persistence

- Text below 32 KiB uses identity encoding; larger text uses gzip + Base64 only when compression is smaller.
- Attachment bytes use Base64 and use gzip only when that reduces payload size.
- Payload objects contain exactly `encoding` and `data`; attachment objects contain exactly `name` and `payload`. Attachment names are unique, nonblank basenames without control characters or path segments.
- Messages, attachments, WebSocket frames, JSON bodies, and history responses have no application-level resource cap.
- History keeps stable Room-sequence cursors, a default 50-item page, and accepts any explicit positive integer limit without silent truncation.
- `messageId` is an opaque idempotency key. Reusing it with different text, attachment names, attachment order, attachment content, target, or causal parent fails. Reusing it with identical content returns the prior acceptance without redelivery.
- Room metadata and history share one SQLite database using WAL with `synchronous = FULL`; it stores canonical encoded payload fields rather than derived byte counts.
- Room deletion atomically removes metadata, Room sequence, and complete history; it needs no deletion marker or reconciliation path.
- The Hub data directory has an exclusive lock; two Hub processes cannot write the same data.

The `messages.sqlite` schema has its own storage version, currently `5`, independent of wire protocol version `7`. A new database creates the three current tables (`rooms`, `room_sequences`, and `messages`), the sender-history index, and the version atomically. An existing database must contain exactly the current non-internal tables and index at the current storage version or Hub startup fails with `unsupported pre-release storage; start with an empty data directory`.

The Hub never converts storage on startup. To upgrade from storage version 3 or 4, stop the owning Hub and back up its data directory. Run the migration before starting the upgraded Hub, and update clients to wire protocol `7` before reconnecting:

```bash
bun run migrate:storage --data-dir ~/.omp/a2a
```

The script resolves the data directory exactly like the Hub (`--data-dir`, then `OMP_A2A_HUB_DATA_DIR`, then `~/.omp/a2a`) and refuses to run while a Hub owns that directory. It removes the retired message approval column, and for version 3 also converts the project-based schema to Rooms. Both paths preserve every Room, sequence, message, attachment, timestamp, and reply reference in one transaction. The CLI then reopens the database through `HubStore` to validate the migrated schema. It prints `outcome: "migrated" | "current" | "absent"`; `current` is a no-op, and unsupported versions are rejected.

## Verify

### Local release gate

```bash
bun install --frozen-lockfile
bun run verify
bun run audit
docker compose --project-name omp-a2a-boundary-smoke config --quiet
```

`bun run verify` is the canonical source gate: zero-warning Biome formatting/lint/import checks, TypeScript 7 strict no-emit checking, both Bun entry-point builds, all Bun tests, and the SQLite Room-store plus live in-process Hub smokes. Coverage includes WebSocket Presence, single-attempt Delivery outcomes, attachment ownership and history, atomic Room deletion, current unified storage creation/reopen and fail-closed schema guards, uncapped trusted payload and history paths, Hub restart semantics, and command completion. `bun run audit` separately fails on high or critical production-dependency advisories.

### Docker boundary

```bash
docker compose --project-name omp-a2a-boundary-smoke up -d --build --wait --wait-timeout 90
OMP_A2A_SMOKE_HUB_URL=http://127.0.0.1:4173 bun run smoke:docker
docker compose --project-name omp-a2a-boundary-smoke down --volumes --remove-orphans
```

The dedicated Compose project keeps this disposable smoke volume separate from the operator's normal Hub volume. CI uses the same project name for configuration, startup, failure logs, and unconditional teardown.

`smoke:docker` targets `OMP_A2A_SMOKE_HUB_URL` when set; otherwise it resolves the normal global client configuration. It crosses the public HTTP and WebSocket boundary, verifies persisted history, and deletes its temporary Room. GitHub Actions runs source, production dependency audit, and container gates independently; pins third-party actions by commit SHA; grants read-only repository access; cancels superseded runs; and always removes container resources. Dependabot checks Bun, Actions, and Docker dependencies weekly.

The dated tool/version rationale and rejected alternatives are recorded in [`docs/ci-best-practices-2026-08-11.md`](docs/ci-best-practices-2026-08-11.md).

## Layout

```text
claude-code/               # Claude Code plugin (manifest, /a2a command, entry)
src/
  extension.ts             # human commands + three model tools
  operations.ts            # canonical runtime shared by commands and model tools
  local-attachments.ts     # sender local:// snapshots + receiver materialization
  config.ts                # repository connection defaults
  config-document.ts       # shared YAML/JSON parsing and owner-supplied schema validation
  paths.ts                 # Hub storage and configuration paths
  types.ts                 # Room/config shapes and name validation
  claude-code/
    bridge.ts              # MCP server: channel delivery and tools
    attachments.ts         # file-path attachment snapshots + inbox copies
    main.ts                # stdio entry used by the plugin
  hub/
    server.ts              # HTTP control/history + WebSocket attachment
    realtime-server.ts     # Presence, routing, broadcast, delivery
    connection.ts          # extension WebSocket client
    presence.ts            # in-memory Presence registry
    store.ts               # versioned SQLite Room metadata, sequences, history, and schema guard
    realtime-types.ts      # versioned protocol types
    payload.ts             # text and attachment codecs
    client.ts              # HTTP Room/history client
    data-lock.ts           # exclusive Hub data directory ownership
    cli.ts                 # standalone Hub process
    types.ts               # metadata and encoded payload shapes
scripts/
  migrate-storage.ts       # explicit locked storage migration from 3 or 4 to 5
  smoke.ts                 # persistent SQLite Room-store scenario
  smoke-hub.ts             # in-process HTTP/WebSocket Hub scenarios
  smoke-docker.ts          # public boundary scenario against a selected running Hub
```

Detailed repository maps are available in [`codemap.md`](codemap.md), [`src/codemap.md`](src/codemap.md), [`src/hub/codemap.md`](src/hub/codemap.md), and [`scripts/codemap.md`](scripts/codemap.md).

The implemented realtime model and its accepted tradeoffs are recorded in [`docs/realtime-presence-architecture.md`](docs/realtime-presence-architecture.md).
