# Memory

`Memory` is Memmy's local-first memory service. It stores data in SQLite by
default and exposes memory operations through an HTTP service and the
`memmy-memory` CLI.

## Requirements

- Node.js 20 or later
- npm

## Development

Run the main workflows from the repository root:

```bash
npm run memory:serve:dev
npm run memory:test
npm run memory:lint
npm run memory:build
```

The development server entry point is `Memory/src/server/index.ts`. After a
build, the server entry point is `Memory/dist/src/server/index.js`, and it can be
started with:

```bash
npm run memory:serve
```

The service listens on `http://127.0.0.1:18960` by default. Override its
settings after `--`:

```bash
npm run memory:serve:dev -- \
  --host 127.0.0.1 \
  --port 18960 \
  --db ~/.memmy/memory-service/memory.sqlite \
  --config ~/.memmy/config.yaml
```

The built-in Memory panel is available at `/` and `/viewer`.

## Configuration

Unless `--config` is provided, the service checks these locations in order:

```text
MEMMY_CONFIG
~/.memmy/config.yaml
```

A minimal local configuration is:

```yaml
memmyMemory:
  version: 1
  activeProfile: byok
  storage:
    mode: local
    backend: sqlite
    sqlitePath: ~/.memmy/memory-service/memory.sqlite
    endpoint: http://127.0.0.1:18960
    token: local-token
  profiles:
    byok:
      embedding:
        provider: local
```

The `MEMMY_MEMORY_HOST`, `MEMMY_MEMORY_PORT`, and `MEMMY_MEMORY_DB`
environment variables override the corresponding server settings. The
`MEMORY_SERVICE_*` aliases are also accepted.

OpenAI-compatible embedding inputs are split without truncating the source text.
Known OpenAI embedding models use a 7,500-token per-input budget. Opaque aliases
(such as BGE deployments) use a 4,000-token estimate plus an independent 12,000-byte
UTF-8 cap, because the provider may use a different tokenizer. Splits preserve
Unicode characters; chunk vectors are length-weighted and combined into one
vector per original input. Set `memmyMemory.embedding.maxInputTokens` /
`MEMMY_EMBEDDING_MAX_INPUT_TOKENS`, or for opaque aliases
`memmyMemory.embedding.maxInputBytes` / `MEMMY_EMBEDDING_MAX_INPUT_BYTES`, to lower
these limits. Defaults are conservative guards, not guarantees of an unknown
provider's context window. Budgets too small for a complete character fail
locally without retrying or dropping text.

Embedding workers isolate a rejected batch by trying each original item once
for input-related HTTP 400/413/422 failures, including generic parameter errors.
Successful siblings are saved; a still-invalid item stops automatic retries.
Authentication/configuration, quota, rate-limit and server errors do not trigger
this fan-out. This applies to both new jobs and the embedding retry queue.
Provider codes and messages for unsupported operations, insufficient quota/balance,
and rate limits are classified before generic HTTP 400 errors. Rate limits retain
delayed retry behavior; model/account configuration failures require intervention.
Decoded empty chunks are removed from the embedding plan before requests and
aggregation. If an original has no usable chunks, `(empty)` is embedded under the
same input budgets so output vectors remain aligned with the originals.
Previously failed records require an explicit retry/reindex; updating the code
does not automatically reset their failed state.

All remote summary-model calls (capture, reflection, long-turn splitting,
reward scoring, retrieval filtering, and turn routing) are clipped before
requesting when their estimated input would exceed an 8,192-token context;
the requested output budget and a 512-token provider overhead margin are
reserved first.

Ordinary HTTP APIs require a valid bearer token or `x-api-key`, including admin
shutdown during startup. Local SQLite initialization, installation, upgrade and
direct server startup reuse the configured `storage.token`; when absent they
persist a random token in the shared config before listening. A failed config
write stops startup. Nonempty `MEMMY_MEMORY_TOKEN` / `MEMORY_SERVICE_TOKEN`
overrides remain supported for direct starts. OS-managed services use the shared
file: registration saves an explicit environment token if the file has none,
and rejects a conflicting value before stopping the existing service.

The CLI, bundled Hooks and plugins read the shared config automatically. Manual
clients such as curl or Postman must send `Authorization: Bearer <storage.token>`;
previously anonymous ordinary requests now return 401. Keep the token private and
out of logs and URLs. Health (`/health`, `/api/v1/health`) stays public. The local
Viewer keeps its existing loopback, Host, Origin and request checks.

Desktop verifies rejection without credentials and acceptance with its token
before reusing a running service. Verified old managed services are switched only
after startup/migrations finish and their database lock is released. Credential
mismatches or unknown owners produce an error instead of a forced takeover.
Update an independently managed old service through its own installer. Failed
authentication during CLI activation does not reactivate an unverified old runtime.

This shared credential retains full local-service privileges; it is not per-Agent
access control or an OS security boundary against agents that can read local files.
The HTTP helper's `allowAnonymous: true` is an explicit test opt-in and is never
enabled automatically by the packaged entry point.

## CLI

Run the CLI directly from source inside the `Memory/` directory:

```bash
npx tsx src/cli/index.ts health --url http://127.0.0.1:18960
```

After building, use the compiled entry point:

```bash
node dist/src/cli/index.js health --url http://127.0.0.1:18960
```

Available commands:

```text
memmy-memory init
memmy-memory install
memmy-memory serve
memmy-memory health
memmy-memory reload-config
memmy-memory session open
memmy-memory session close <sessionId>
memmy-memory turn start
memmy-memory turn complete <turnId>
memmy-memory search <query>
memmy-memory add <content>
memmy-memory get <id>
memmy-memory get <id> --verbose
memmy-memory delete <id>
memmy-memory raw <method> <path>
```

Use `--url`, `--token`, `--user-id`, `--source`, or `--config` to select the
target service and namespace for an individual command. The CLI automatically
uses the saved token only for the configured service origin (scheme, host and
port). To authenticate to a different origin, pass its token with `--token`
or set `MEMMY_MEMORY_URL` and `MEMMY_MEMORY_TOKEN` together. The legacy
`MEMORY_SERVICE_URL` and `MEMORY_SERVICE_TOKEN` also form a pair. Install
and upgrade require a matching credential if the shell supplies a token for
another origin and the target configuration has none.

With the desktop Memory service, `add`, `get` and `search` use the current
directory or an explicit `--workspace-path`. A project binding covers that
directory and its descendants. In a bound directory, `add` also submits the
entry to project memory, `get` can read project IDs and `search` ranks project
results together with local results. Outside a binding, only local memory is
available. An explicit session keeps its original workspace when known.

`memmy-memory get` prints compact, agent-readable content by default. Add
`--verbose` to inspect the complete JSON detail response.

`memmy-memory serve` does not start the local HTTP service. It only reports how
to connect this standalone CLI to an external Memory service.

For npm package installation and agent-skill setup, see
[`src/cli/npm/README.md`](src/cli/npm/README.md). For the integration-test
layout, see [`tests/service/README.md`](tests/service/README.md).
