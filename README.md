# ldl · Letta Downloader

`ldl` makes a new native **Letta Code local-backend** agent from a Letta Cloud agent. It reads Cloud data through the individual endpoints, then builds the local files directly. It does not use agent-file export/import or write to Cloud.

## Quick start

Requires Node.js 20.12+, Git, and a Letta Code build with the native local backend and v2 transcript support. This is **not** an importer for a self-hosted Letta API server or its database.

```sh
npx --yes --package github:4shub/ldl -- ldl
```

No checkout or global install needed. This runs the CLI from GitHub while `@4shub/ldl` is not yet available on the public npm registry.

1. Enter your Letta Cloud API key at the masked prompt.
2. Search for an agent and confirm the destination. By default, `ldl` uses `$LETTA_LOCAL_BACKEND_DIR` if set, or `~/.letta/lc-local-backend`. Pass `--storage-dir <path>` to override it.
3. Run the command printed by `ldl` to open the new agent in Letta Code. Each download creates a new local agent ID without replacing the source.

## What's copied

- **Native:** agent name, description, tags, system prompt, compatible model handle, core memory blocks (as MemFS files for non-MemFS agents), the primary Cloud MemFS repository when enabled, and transcripts for the default, active and archived conversations.
- **Preserved as data:** raw message rows, agent settings, tool and source definitions when returned by Cloud, core block metadata, legacy archival passages when exposed, and an ID mapping. These are not activated as tools or indexed as archival memory. Unsupported message types, remote attachment references, and unpaired tool returns may only be usable as raw data. Cloud context references are mapped where possible, not guaranteed to reproduce the exact next Cloud turn.
- **Not migrated:** attached source documents, secondary/shared MemFS repositories, secrets, credentials, provider configuration, Cloud integrations, schedules, environment/workspace files, and permissions. Local model access must be configured separately. Exit the local agent session before editing its data directly.

Downloads use one REST request at a time with a 2.5-second minimum cooldown, pages of 50 messages, bounded exponential backoff and `Retry-After` handling. `--delay-ms 5000` slows requests further. The percentage is an estimate weighted by completed conversations; message totals are used when supplied by the API. When no total is available, the message tally still updates on every page. Cloud reads are not a transactional snapshot; avoid chatting with the source agent during the copy. A cancelled/failed download does not publish an agent, and restarting begins a new copy.

The key is never saved by `ldl`. The exported content itself may be sensitive: keep the local storage folder private and review the imported agent and its memory before running it. Source: [Letta REST API reference](https://docs.letta.com/api/resources/agents) and the [Letta Code local backend](https://github.com/letta-ai/letta-code/tree/main/src/backend/local).

## Development

```sh
npm ci
npx --yes --package . -- ldl --help
npm test
npm pack --dry-run
```

Set `LDL_LETTA_CODE_CHECKOUT` to a Letta Code source checkout with dependencies installed to also load a migrated fixture through its real `LocalStore`. The optional smoke test uses `bun` (or the `LDL_BUN` executable path).
