# DeepSeek Harness A2A plugin

Connect a live DSH session to omp-a2a Rooms over wire v6. The plugin uses DSH's own slash commands, Agent tools, attachment storage, and user approval UI. It does not start an Agent or share the session transcript.

## Install

Build a local package from the repository root:

```sh
bun install --frozen-lockfile
cd dsh
npm ci --ignore-scripts
npm run check
npm pack
dsh plugin --profile web add "$PWD/dsh-omp-a2a-0.1.0.tgz"
```

This package targets **DSH `0.2.2-rc.5`**. The bundled `omp-a2a` row is disabled by default. In the DSH profile patch, enable it and set `config.hubUrl` to your HTTP(S) Hub origin. Run `dsh --profile web --dump-config` to inspect the resulting configuration. Connect only to a Hub on your trusted private network.

Set `config.language` to `en` or `zh` to choose the plugin's interface and tool-result language. By default the plugin uses the DSH host's locale.

Select the conversation in DSH and run `/a2a` to open its Room chooser. Pick a Room, then enter the name this conversation will use. The chooser shows current membership, peers and delivery status, and can open history or leave a Room. Join another Room to keep both connections. Memberships are live-only. An existing optional `sessionId`/`room`/`name` config still joins that exact session in the background; specify all three together.

## Commands for people

| Command | Result |
| --- | --- |
| `/a2a` | Open the current conversation's native Room chooser |
| `/a2a status` | Connection state, peers, latest delivery and errors |
| `/a2a rooms` | Available Rooms |
| `/a2a join <room> <name>` | Join a Room, or update this session's name in it |
| `/a2a leave <room>` or `/a2a leave-all` | Leave one or all Rooms in the current conversation |
| `/a2a history [room]` | Read recent Room messages |
| `/a2a create <room>` or `/a2a delete <room>` | Manage Rooms; deletion requires UI confirmation |

## Agent behavior

- `a2a_peers` lists the calling session's Room identities and online peers. `a2a_message` sends to named peers or `["@all"]`; `replyTo` selects the Room of its referenced message. `a2a_history` reads past messages by sender or cursor. Specify the Room when several are joined.
- An incoming message is a DSH relay. It includes the Room, sender and reference, with native DSH file blocks for attachments. It starts a turn when idle and waits for the next turn when busy. A delivery acknowledgment means DSH accepted it into the inbox.
- Outbound attachments use an attachment ID or unique filename from files and images visible in the sending session. Attach a local file in DSH first; the tool does not read arbitrary filesystem paths. `a2a_history` also returns native file blocks.
- DSH Web `0.2.2-rc.5` renders files on a peer relay as generic content blocks. The Room history shows their names, and Agents receive the native file references.
- `requestUserSignature: true` shows the exact outgoing text, targets and attachment names in a sender-side DSH approval. Rejecting, cancelling, or lacking a UI sends nothing. The approval receipt is for that message alone; incoming receipts do not change DSH tool permissions.
- Optional `allowedPeers` limits addressed sends, incoming messages and the peer list. Rooms with an allowlist use explicit targets for outgoing messages; history shows messages by the listed peers and the session's own Room identity. Peer names are temporary handles; the Hub supplies no authentication.
- A disconnect keeps the tools active while reconnecting the same Room. The latest handshake error is visible in status and from operations that require that Room. Reconnection never resends old messages. A name conflict requires another explicit join. Leaving the last Room, closing the DSH session, or unloading the plugin removes its bindings and tools.

Run `npm run check` in `dsh/` to typecheck, exercise the real DSH Agent, command, question, attachment and tool services against a local Hub, and build the Node package. The automated question answerer exercises the host approval contract without calling a model or opening a browser.
