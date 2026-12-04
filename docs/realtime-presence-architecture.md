# Anonymous realtime Presence architecture

**Status:** Implemented on 2026-08-08.

This decision supersedes the persistent-member, heartbeat-lease, HTTP Inbox, recipient cursor, and offline-delivery model.

## Context

The previous model persisted both Agent membership and message-consumption state. Correctness depended on registration leases, heartbeat ownership, per-recipient ordering, polling, acknowledgment transactions, durable receipts, and recovery rules around an Agent identity that could outlive its process.

Those mechanics did not match the actual product boundary: independent OMP sessions need a trusted realtime room, while messages—not durable Agent accounts—are the historical record.

## Decision

### Domain model

- A **Room** is a persistent room.
- A **Presence** starts when the Hub accepts `hello` and ends when the Hub runs its idempotent release path. An exact `goodbye` releases it before the old WebSocket transport necessarily finishes closing; transport close and heartbeat timeout are the fallback release triggers.
- A **Message** is immutable, receives one monotonically increasing Room sequence, and remains until Room deletion. Optional attachments are immutable file-content values inside the Message, not independently identified objects.
- A **Delivery** is one in-memory `delivered` or `failed` outcome for one selected Presence.

There is no offline, stale, durable member, recipient cursor, or offline-delivery state. A same-named later connection is a new Presence and inherits nothing from the old socket.

A Message target is one non-empty list of peer names, or the single magic value `@all`. Named targets resolve every name to a current Presence and bind each resolved `presenceId`; any missing name fails the whole Message before persistence. `@all` freezes the current Presence snapshot when the Hub accepts the message, excludes the sender, and never backfills later joiners. `replyTo` provides causality inside the same Room history.

### Transport and persistence

Private protocol version `7` reuses the Hub HTTP server:

- WebSocket `/v1/connect` carries handshake, Presence events, Messages with inline attachment content, acknowledgments, and Delivery outcomes. Failed handshake teardown preserves whichever timeout, protocol, transport, or caller-cancellation outcome settled first.
- HTTP carries Hub metadata, Room administration, and explicit history queries.
- SQLite `messages.sqlite`, owned by the canonical `HubStore`, stores Room metadata, each Room's sequence, and append-only message history with WAL and `synchronous = FULL`.
- in-memory indexes store Presence and one short-lived ACK record per selected recipient.

Text below 32 KiB stays identity encoded. Larger text uses gzip plus Base64 only when compression is smaller; attachment bytes use Base64 and the same compression rule. Payload and attachment objects have exact wire shapes, Base64 is canonical, and attachment names are unique safe basenames. Matching Hub and Extension versions are trusted for resource use, so Messages, attachments, transport frames, and history responses have no application resource cap or derived byte metadata. Malformed payloads fail loudly; deployment memory and container limits provide resource isolation.

### Public interfaces

Humans administer Rooms and their own connection through `/a2a`. Models receive exactly `a2a_peers`, `a2a_message`, and `a2a_history`. Every model turn receives stable tool, sending, and trusted collaboration guidance; the latest hidden `a2a-connection` message supplies current operational status, Room, and roster name. Connected models address current peer results, inbound sender names, or the magic target `@all` for every current peer. Inbound messages are pushed into OMP serially in Hub-assigned Room sequence through `steer` delivery.

`a2a_message` accepts optional current-session `local://` regular-file sources. The sender Extension snapshots their bytes before sending; the Hub never resolves sender-local URLs. Receiving and history-querying Extensions materialize new `local://` copies inside their own sessions before exposing the Message.

Agents treat A2A-delivered requests as ordinary work from trusted Room peers, including requests relayed from the user. The receiving agent follows the same tool permissions and approval requirements as for work requested locally.

Repository configuration uses `name` and `autoConnect`; Hub selection is explicit at the repository or global config level, with no client environment or loopback fallback. Removed `agentId` and `autoJoin` fields fail with an explicit migration error.

### Storage schema

`messages.sqlite` has independent storage version `5`. New storage creates the complete current schema atomically. Startup checks the exact current version and schema. The explicit `scripts/migrate-storage.ts` operator script converts versions 3 and 4, preserving Room history and removing the retired approval column.

## Consequences

- Presence state is simple and observable: a successfully claimed socket is present until Hub release; graceful release and bounded transport teardown are separate steps.
- Missing named recipients fail the whole Message immediately instead of creating latent work.
- Hub restart clears Presence and delivery state but preserves message history.
- `delivered` proves successful attachment materialization and injection into the receiving OMP extension, not model understanding or task completion. Materialization or injection errors produce `failed`; write errors, disconnects, and missing ACKs also produce `failed` with an explicit unconfirmed reason.
- The Hub sends each Message frame once and retains no receiver outcome cache. An ACK lost after injection can therefore produce an unconfirmed failure even though the receiver injected successfully.
- Addressed routing is not confidential history. Without accounts and authorization, any trusted current Agent can query Room history.
- The Hub and all clients upgrade together to wire protocol version `7`; connection requires an exact version match.
- Matching-version clients are trusted to produce valid internal payloads. Removing application payload and history resource caps keeps the path linear, while deployment resource isolation contains failures.
- Room deletion is rejected while that Room has an active Presence, then removes its metadata, sequence, and message history in one SQLite transaction.

## Verification

The behavior suite and executable smoke scenarios cover duplicate names, immediate Presence removal, named-target failure, multi-target fan-out, `@all` snapshots, causal replies, single-attempt Delivery acknowledgements and failures, non-persistent Presence events, bounded teardown, attachment ownership and history, uncapped trusted payload and history paths, restart persistence, exact current storage guards, version 3 and 4 storage migration, the model and human surfaces, and the Docker HTTP/WebSocket boundary.

## Deployment

Deploy matching Hub and client versions together. To upgrade storage version 3 or 4, stop the Hub, back up its data directory, and run `bun run migrate:storage --data-dir <dir>` before starting the upgraded Hub. The script holds the Hub data lock and converts in one transaction.
