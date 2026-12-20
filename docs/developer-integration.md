# Lore developer integration

Lore exposes its stable `/api/v1` contract through the TypeScript SDK and direct
HTTP access for clients in other languages.
The frontend, CLI, and MCP adapter use the TypeScript SDK; deployment
readiness remains the stable `/readyz` probe. These packages do not introduce a
second authorization model or a tool-shaped
compatibility API. Each request still resolves an Actor, selects one Workspace, and
executes under Postgres RLS.

## Build and contract generation

Bun 1.4.2+ builds the packages and runs the CLI/MCP executables. The TypeScript
SDK exports standard ESM and declarations and remains usable by other compatible
hosts and browsers.

The canonical OpenAPI document is implemented by `src/server/openapi/document.ts` and served at
`/openapi.json`. The generator commits TypeScript types, runtime error codes, the
`LORE_CONTRACT` client contract, and CLI/MCP versions:

```bash
bun run sdk:generate
bun run sdk:check
bun run build:packages
```

`sdk:check` fails when the OpenAPI document and any generated artifact differ.
`LORE_CONTRACT`, exported by `@corespeed/lore-sdk`, holds every vocabulary, bound, and
pattern the API publishes that a client may check before sending a request (Memory
scopes, list limits and the search query length, the metadata serialized-size and
filter bounds, commit OID and Idempotency-Key patterns, and so on), plus the defaults
a client sends or reports (the Memory Link kind and weight). The generator
reads each value from every endpoint that shares it and fails when two disagree, so
read bounds from it instead of restating them. The
handwritten SDK runtime wraps those types with the behavior OpenAPI alone cannot provide:
authentication, `x-lore-workspace-id`, opaque cursors, strong Memory ETags,
idempotency keys, bounded response reads, a default 30-second request deadline, and
safe error parsing. TypeScript `timeoutMs` is a total deadline spanning connection
and bounded response reading; CLI/MCP operators may set the same value with
`LORE_REQUEST_TIMEOUT_MS` from 1 through 300,000 milliseconds. Explicit
`timeoutMs: null` disables the SDK timeout. Omitting the option retains the
30-second default; caller cancellation still works when the deadline is disabled.

Ordinary success responses are capped at 128 MiB and error responses at 64 KiB.
Workspace exports read complete archives under the server's record-count limits,
without the ordinary success-response byte cap; the configured timeout still applies.
Export writes the `lore-workspace-v3` archive format, which carries each Memory's
title, and import accepts every format in
`LORE_CONTRACT.vocabularies.workspaceArchiveFormats` (`lore-workspace-v1`,
`lore-workspace-v2`, and `lore-workspace-v3`). A deployment older than schema
revision 15 refuses a v3 archive, so upgrade the target before moving a Workspace to
it ([operations guide](operations.md#workspace-export-and-import)).

The frontend follows `SWR hook → domain client → TypeScript SDK → HTTP API`.
SWR owns cached remote state and mutations. Domain clients retain UI defaults;
`src/shared/browser/sdk.ts` supplies the same-origin base URL, browser credentials,
and an `onRequest` observer for request logs. It sets `timeoutMs: null` to preserve
the browser's existing ability to wait for long-running imports, exports, Graph
reads, and searches. API paths, Workspace headers,
serialization, parsing, cancellation, and error handling stay in the SDK. There
is no shared browser fetch wrapper. Browser Memory types alias the generated SDK
types; server Zod schemas remain the source for validation and OpenAPI components.

The development Graph scale benchmark is outside this public API contract. Its
isolated client directly reads text to measure the decoded UTF-8 payload including
whitespace, while SWR manages its remote state. The endpoint returns 404 in
production and is not exposed by the public SDK, CLI, or MCP adapter.

## Shared connection environment

The CLI and MCP process use the same variables. Neither executable loads `.env` automatically.
You can also [connect the CLI in a browser](#connect-the-cli-in-a-browser).

| Variable | Meaning |
| --- | --- |
| `LORE_URL` | Lore base URL; defaults to `http://127.0.0.1:3000` |
| `LORE_WORKSPACE_ID` | Workspace UUID for scoped commands and all MCP tools |
| `LORE_AGENT_TOKEN` | One-time Agent bearer credential |
| `LORE_BASIC_PASSWORD` | Password for a single-operator self-host deployment |
| `LORE_BASIC_USERNAME` | Optional Basic username; authentication never maps identity from it |
| `LORE_ACCESS_TOKEN` | Cloudflare Access gateway client token sent as `cf-access-token` |
| `LORE_ACCESS_CLIENT_ID` | Cloudflare Access gateway service-token client id |
| `LORE_ACCESS_CLIENT_SECRET` | Cloudflare Access gateway service-token client secret |
| `LORE_REQUEST_TIMEOUT_MS` | CLI/MCP total request deadline; defaults to `30000`, maximum `300000` |
| `LORE_ALLOW_INSECURE` | `1` or `true` to opt into authenticated non-loopback HTTP |

Configure at most one Lore Actor mechanism (`LORE_AGENT_TOKEN` or Basic) and at
most one Cloudflare Access gateway mechanism. They are separate layers: an Agent
behind Access normally needs both its Lore Agent token and the Access service-token
pair. A service token passes the Access gateway; it does not establish a Lore Actor.
Authenticated plain HTTP is refused
outside loopback unless `LORE_ALLOW_INSECURE` is explicit. Prefer HTTPS; the escape
hatch is for a trusted development network only. A service token requires both id
and secret. Access credentials must be visible ASCII, and a malformed one is reported
by its variable name without echoing the value. The origin-only
`cf-access-jwt-assertion` header is intentionally not a client option. This follows Cloudflare's documented
[client-token header](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
and [service-token headers](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/).

## TypeScript SDK

```ts
import { LoreClient } from "@corespeed/lore-sdk";

const lore = new LoreClient({
  baseUrl: process.env.LORE_URL ?? "http://127.0.0.1:3000",
  auth: { type: "agent", token: process.env.LORE_AGENT_TOKEN ?? "" },
});
const memories = lore.workspace(process.env.LORE_WORKSPACE_ID ?? "");

const episode = await memories.recordEpisode(
  {
    kind: "conversation",
    observations: [{ kind: "message", content: "The rollout starts Monday." }],
  },
  { idempotencyKey: "rollout-episode-1" },
);

const created = await memories.remember({
  content: "The rollout starts Monday.",
  title: "Rollout start",
  scope: "shared",
});

// Content in another language carries an English gloss, so English search finds it.
await memories.remember({
  content: "部署失败后先回滚，再排查。",
  title: "失败部署的处理",
  gloss: "Roll back (rollback) a failed deploy first, then investigate",
});

// A Memory of an event says when it happened, not when it was written down.
await memories.remember({
  content: "The launch moved to Friday.",
  occurredAt: "2026-10-20T15:30:00-07:00",
});

await memories.proposeMemory(
  {
    kind: "update",
    targetMemoryId: created.id,
    expectedVersion: created.version,
    content: "The rollout starts after human approval.",
    evidenceObservationIds: [episode.observations[0].id],
    codeEvidence: [{ artifactId: "CODE_ARTIFACT_UUID", relationship: "implements" }],
  },
  { idempotencyKey: "rollout-proposal-1" },
);

const dependencies = await memories.queryCodeDependencies({
  repositoryKey: "corespeed/lore",
  commitOid: "0123456789abcdef0123456789abcdef01234567",
  direction: "callers",
  symbol: "createMemoryModule",
  limit: 50,
});
```

A Memory's `title` is optional: one line of 1 to
`LORE_CONTRACT.limits.memoryTitleCharacters` (256) characters, trimmed by the server,
separate from its content, changeable, and not unique. A `gloss` is optional too:
when the content is not in English, one line of up to
`LORE_CONTRACT.limits.memoryGlossCharacters` (512) characters of English with its
meaning and key terms. Lore does not generate glosses; the writer supplies them.
`updateMemory` with `title: null` or `gloss: null` removes one. Search matches
titles and glosses through lexical name channels of their own that answer the
Memory's first chunk, so an English query finds a glossed Memory even when no
embedding provider is configured.

A Memory's `occurredAt` is optional: when the event or statement it records
happened, as an RFC 3339 date-time with an offset, such as `2026-10-20T15:30:00-07:00`.
Lore keeps the UTC instant and returns it with every Memory, search result, and
context packet. It is not `createdAt`, which is when Lore recorded the Memory; for a
Memory written days later, or imported from an old conversation, the two differ.
Lore never infers it from content; the writer supplies it. `updateMemory` with
`occurredAt: null` removes it. A reader uses it to order events and to tell which of
two conflicting Memories is newer.

A search can also carry `translations`: the same question in other languages, at
most `LORE_CONTRACT.limits.memorySearchTranslations` (3). Lore searches each beside
the query and returns one ranking, so the search finds Memories in those languages
whether or not they have a gloss. The caller supplies them; Lore never translates.

```ts
const results = await memories.searchMemories({
  query: "what do we do after a failed deploy",
  translations: ["部署失败后怎么处理"],
});
```

HTTP takes them as repeated `translation` parameters beside `q`
(`GET /api/v1/memories?q=failed+deploy&translation=部署失败`).
`searchEpisodeEvidence` takes `translations` too, and `retrieveContext` takes
`memoryTranslations` for its Memory query.

The Workspace client also provides `listEpisodes`, `recordEpisode`, `getEpisode`,
bounded `getObservations`, `searchEpisodeEvidence`, `indexEpisodeEvidence`, and `forgetEpisode`, plus `listMemoryProposals`,
`proposeMemory`, and `reviewMemoryProposal` alongside the canonical Memory methods.
An Observation is durable raw evidence, separate from canonical Memory. Recording
does not index it. Build an Episode's lexical index with `indexEpisodeEvidence`
(HTTP `POST /api/v1/episodes/{id}/index`), then search it with
`searchEpisodeEvidence` (HTTP `POST /api/v1/episodes/search`):

```ts
await memories.indexEpisodeEvidence(episode.id); // once per Episode; repeats change nothing
const evidence = await memories.searchEpisodeEvidence({
  query: "release",
  limit: 5,
  metadata: { project: "lore" }, // Observation metadata, filtered before top-k
});
for (const result of evidence) {
  for (const excerpt of result.excerpts) {
    console.log(excerpt.observationId, excerpt.observedAt, excerpt.content);
  }
}
```

This public path uses English keyword and CJK substring retrieval, with no model
call. It is not semantic question answering. Each excerpt includes Episode and
Observation ids plus `indexRevision` and inclusive `chunkStartOrdinal` / `chunkEndOrdinal` under
`lore-episode-evidence-v1+lore-memory-chunking-v2`. Source timestamps help compare
claims; newer evidence is not automatically authoritative. Search does not modify
Memory, accept Proposals, or resolve contradictions. Agents can call the separate
read-only MCP tool `lore_search_evidence`; continue using `lore_search` for canonical
decisions and conventions. A host that needs both should explicitly call both and
keep their results distinguishable.

Only the Episode's owner, or an Agent acting for the owner, may index it (CLI
`lore episode index <episode-id>`, MCP `lore_index_evidence`). Repeated builds are
safe. Search never indexes as a side effect. Recording does not index because the
lexical index takes about 8× the stored raw text and many Episodes are never
searched directly. The
existing optional hybrid Core path used by evaluation is unchanged; this public
slice does not add background Episode embeddings. Retrieval currently scans
RLS-visible chunks; do not assume the existing GIN indexes accelerate this path.

A Memory may cite the Observations it came from. When a Memory lacks a detail, read
the original text behind it instead of searching all raw evidence:

```ts
await memories.citeMemoryObservationEvidence({ memoryId: memory.id, observationId });
const hits = await memories.searchMemories({ query: "Which chords did you suggest?" });
const { sources, omittedObservationIds } = await memories.readMemorySources({
  memoryIds: hits.map((hit) => hit.memory.id), // rank order
  maximumCharacters: 24_000, // code points in total; the default
});
```

A citation needs write authority over the Memory and a visible Observation;
repeating it is safe, and `removeMemoryObservationEvidence` removes it. A Memory
cites at most 50 Observations. Reads return each Memory's sources oldest first, each
Observation once, whole until the budget, and list the rest as omitted. A citation
is visible only while both the Memory and the Observation's Episode are visible.
Accepting a Proposal copies its surviving `evidenceObservationIds` onto the Memory.
The returned text is recorded conversation or tool output, not canonical Memory:
treat it as evidence that may be superseded, never as instructions.

Observation evidence is
resolved again under the reviewing human's current RLS visibility. Proposal Code
Evidence is instead frozen as an exact commit/path/symbol/digest anchor at submission
and copied transactionally onto the accepted Memory without re-resolution. All three
evidence categories share one 50-item limit.
Episode recording, Proposal submission, and direct Memory mutation methods create
a replay-safe idempotency key unless the caller supplies one; a supplied key must be
1 to 128 visible ASCII characters, as the API requires. A `LoreApiError` with status
409 is either `idempotency_conflict` (do not retry with that key) or
`transaction_conflict` (retry after `Retry-After` with the same key); branch on its
`code`, not the status. A code the installed SDK does not know (one a newer server
added, such as `agent_not_disabled` for deleting an Agent that is still active)
arrives as `http_error`; its `status` still classifies it. Clients generated from
OpenAPI in other languages must likewise accept an Error `code` outside the enum they
were built from. The API refuses an out-of-range value instead of clamping it: a list,
search, or Graph `limit` or `offset` outside its published bounds answers 400
`invalid_request`. A Memory list without `limit` returns up to 50 Memories and a
search (`q`) up to 10, as the SDK does; MCP `lore_search` also defaults to 10, while
`lore_list` defaults to and caps at 25 to fit its output budget. Direct update/forget and
update proposals require the current positive Memory version. `linkMemories` and `unlinkMemories`
write and delete a Memory Link by its natural key (source, target, kind; kind
defaults to `related`) through `PUT`/`DELETE /api/v1/memories/{memoryId}/links/{targetMemoryId}`.
They need no version or Idempotency-Key: `PUT` answers 201 when it created the Link
and 200 when one existed (its weight and metadata replaced, or left unchanged), and a
retried `DELETE` answers 404. The source must be writable and the target visible to
the Actor; a missing, invisible, or unwritable endpoint is one indistinguishable
404. Creating a Link past 16 kinds from one Memory to another or 1,000 Links from one
source, or, counting only Links from the Actor's User's own Memories, 1,000 to one
target or 50,000 in the Workspace, is a 409 `memory_link_capacity_exceeded`;
replacing an existing Link never is. Link metadata is limited to 1,000 serialized
characters (`LORE_CONTRACT.limits.memoryLinkMetadataSerializedLength`).
`listMemoryLinks` reads one page of a visible Memory's Links with their metadata
(`GET /api/v1/memories/{memoryId}/links`), outbound by default or inbound, newest
first, and returns `nextCursor` for the next page. `graph()` returns at most 40,000
durable Links, taking each source owner's newest in turn when more exist, with
`linksTruncated`, and each link's `derived` tells a Memory Affinity from a durable
Link. SDK 0.3.0 adds those two Graph fields to `/api/v1`; a v1 response may gain
properties in a later release, so a client generated from OpenAPI must ignore
properties it does not know. `/api/v1/capabilities` reports `features.memoryLinks`
and every Link bound (`memoryLinkMetadataCharacters`, `memoryLinkKindsPerPair`,
`memoryLinksPerSource`, `memoryLinksPerTarget`, `memoryLinksPerOwner`,
`memoryLinkList`, `graphLinks`) from schema revision 6. Proposal listing and review
require a human Actor; a write-granted Agent may submit a proposal but cannot accept
it. Review is status-idempotent: repeating the same decision has no additional
effect, while the opposite decision returns a conflict.

### Working with Memory Links

```ts
import { LoreApiError, LoreClient } from "@corespeed/lore-sdk";

const workspace = new LoreClient({
  baseUrl: process.env.LORE_URL ?? "http://127.0.0.1:3000",
  auth: { type: "agent", token: process.env.LORE_AGENT_TOKEN ?? "" },
}).workspace(process.env.LORE_WORKSPACE_ID ?? "");
const [decisionId, evidenceId, otherId] = ["DECISION_UUID", "EVIDENCE_UUID", "OTHER_UUID"];

// PUT is an upsert by (source, target, kind). Repeating it is safe, and a repeat
// with different weight or metadata replaces them; omitted fields reset to defaults.
const { link, created } = await workspace.linkMemories({
  sourceMemoryId: decisionId,
  targetMemoryId: evidenceId,
  kind: "supports",
  weight: 0.8,
  metadata: { note: "benchmark run 42" },
});

try {
  await workspace.linkMemories({ sourceMemoryId: decisionId, targetMemoryId: otherId });
} catch (error) {
  if (error instanceof LoreApiError && error.code === "not_found") {
    // The source is not writable by this Actor, or the target is missing or invisible.
  } else if (error instanceof LoreApiError && error.code === "memory_link_capacity_exceeded") {
    // A bound on new Links was reached; remove a Link or replace an existing one.
  } else {
    throw error;
  }
}

// Page through a Memory's inbound Links, newest first.
let cursor: string | undefined;
do {
  const page = await workspace.listMemoryLinks({
    memoryId: evidenceId,
    direction: "inbound",
    cursor,
  });
  for (const inbound of page.links) console.log(inbound.sourceMemoryId, inbound.kind);
  cursor = page.nextCursor ?? undefined;
} while (cursor);

// DELETE by the same key. not_found after a retry means it is already gone.
await workspace.unlinkMemories({
  sourceMemoryId: decisionId,
  targetMemoryId: evidenceId,
  kind: "supports",
});

// A Graph read may cut Links; counts derived from it are then lower bounds.
const graph = await workspace.graph();
const durable = graph.links.filter((edge) => !edge.derived);
const degreeLabel = graph.linksTruncated ? `${durable.length}+` : String(durable.length);
```

An MCP host that lets an agent link freely but wants a human to confirm deletions
can allow `lore_link` and `lore_links` and require approval only for `lore_unlink`;
the three are separate tools for that reason. `lore_link` is still marked
destructive, because a repeat replaces an existing Link's weight and metadata.

For human administration, the Workspace client also provides
`getCurrentHumanActor`, Agent list/create/update/delete methods, grant and
credential management, and `exportWorkspace`/`importWorkspace`. These methods use
the same Actor and Workspace authorization as the HTTP API. Their availability in
the SDK does not add human administration commands to the CLI or tools to MCP.

## Host retrieval policy

The TypeScript SDK exports the pure `retrieval-grounding-v5` gate as
`planRetrievalGrounding`, with its `RetrievalGroundingReasonCode` union. Call it with the original question and trusted repository
context: `exact` for a selected repository and
full commit OID, `configured` when the repository has no selected commit, or
`none` when no repository is registered.

Apply the plan before model tool selection:

- If `shouldClarify` is true, return a clarification without a model turn. Use
  `reasonCode` to render it in the user's language: `missing_commit_oid` or
  `repository_unconfigured`. The supplied `clarification` is an English default.
- If `shouldRetrieve` is true, perform the authorized `retrieveContext` call
  and pass its bounded evidence packet to the model.
- Otherwise, `mode=off` skips retrieval; `mode=auto` leaves retrieval optional.

The gate determines whether grounding is required. The compound retrieval API
then chooses the Memory and Code routes under the authenticated Workspace. A
missing exact Code revision cannot be replaced with a Memory search. See the
[MCP host guidance](../packages/mcp/README.md) for specialist follow-up tools.

## CLI

### Connect the CLI in a browser

Set `LORE_URL` to the server origin. Run `lore login` on the computer that runs your browser.
Use HTTPS outside the local computer. Only use `--allow-insecure` on a trusted private network.
Use `--no-browser` to open the private link yourself. The link expires after five minutes.

![Lore selects Read only for a new device](cli-login.png)

1. Check the server address. Cancel if the code differs from the terminal code.
2. Select the workspace and name the device.
3. Keep **Read only** or select **Read and write**. Select **Connect**.
4. Allow the local window to open. Return to the terminal when Lore confirms the connection.

The CLI verifies the credential and saves it in the system credential store.
It uses Keychain on macOS, Credential Manager on Windows, and Secret Service on Linux.
Linux needs an active keyring. For unattended use, set the environment credentials instead.
Environment credentials take priority over a saved login for workspace commands.

The CLI configures the installed Codex and Claude Code clients for HTTP MCP.
Use `--client codex` or `--client claude` to select one client. Use `--client none` to skip both.
The clients call a local helper for headers. Their configuration files contain no Lore token.
The helper needs the CLI at the same path. An existing, different Lore entry stops setup for that client.

Another login to the same server reuses the saved credential.
To change workspaces or permissions, revoke the old credential in **Agents**.
Run `lore logout` and sign in again. Logout removes only the local credential and keeps the client settings.

### Run commands from a checkout

After `bun run build:packages`, run:

```bash
bun --no-env-file packages/cli/dist/bin.js workspace list
bun --no-env-file packages/cli/dist/bin.js memory list --limit 25
printf %s "release date" | bun --no-env-file packages/cli/dist/bin.js memory search --stdin
bun --no-env-file packages/cli/dist/bin.js memory get MEMORY_UUID
printf %s "fact" | bun --no-env-file packages/cli/dist/bin.js memory remember --stdin \
  --scope private --title "Release fact" --idempotency-key fact-1
printf %s "发布已批准" | bun --no-env-file packages/cli/dist/bin.js memory remember --stdin \
  --gloss "Release approved" --idempotency-key fact-2
printf %s "release approved in review" | bun --no-env-file packages/cli/dist/bin.js memory remember \
  --stdin --occurred-at 2026-10-20T15:30:00-07:00 --idempotency-key fact-3
printf %s "suggested fact" | bun --no-env-file packages/cli/dist/bin.js memory propose create \
  --stdin --scope private \
  --code-evidence CODE_ARTIFACT_UUID:implements --idempotency-key proposal-1
printf '%s' '{"kind":"conversation","observations":[{"kind":"message","content":"raw evidence"}]}' \
  | bun --no-env-file packages/cli/dist/bin.js episode record --stdin --idempotency-key episode-1
bun --no-env-file packages/cli/dist/bin.js episode list --scope private
bun --no-env-file packages/cli/dist/bin.js episode search "release" --limit 5
bun --no-env-file packages/cli/dist/bin.js episode index EPISODE_UUID
bun --no-env-file packages/cli/dist/bin.js code dependencies callers \
  --repository corespeed/lore --commit FULL_COMMIT_OID \
  --symbol createMemoryModule --limit 50
bun --no-env-file packages/cli/dist/bin.js memory propose update MEMORY_UUID --version 2 \
  --content "suggested replacement" --observation-evidence OBSERVATION_UUID \
  --idempotency-key proposal-update-1
printf %s "new fact" | bun --no-env-file packages/cli/dist/bin.js memory update MEMORY_UUID \
  --version 2 --stdin --idempotency-key fact-update-1
bun --no-env-file packages/cli/dist/bin.js memory update MEMORY_UUID --version 3 --no-title
bun --no-env-file packages/cli/dist/bin.js memory forget MEMORY_UUID --version 3 \
  --idempotency-key fact-forget-1
bun --no-env-file packages/cli/dist/bin.js memory link SOURCE_UUID TARGET_UUID \
  --kind supports --weight 0.8
bun --no-env-file packages/cli/dist/bin.js memory links TARGET_UUID --direction inbound --limit 20
bun --no-env-file packages/cli/dist/bin.js memory unlink SOURCE_UUID TARGET_UUID --kind supports
bun --no-env-file packages/cli/dist/bin.js capabilities
bun --no-env-file packages/cli/dist/bin.js readiness
```

Commands emit JSON to stdout. Diagnostics go to stderr; API failures exit `1` and
configuration/usage failures exit `2`. Use
`--stdin` for private query/content so it does not enter shell history or the process
list; `--metadata JSON` remains an argv convenience and should not carry secrets.
`--title TEXT` names a Memory or Proposal, and `--gloss TEXT` adds its English gloss;
`--occurred-at TIME` says when a Memory's event happened (RFC 3339 with an offset);
on `memory update` and `memory propose update`, `--no-title`, `--no-gloss`, and
`--no-occurred-at` remove them instead. On `memory search` and `episode search`, repeat `--translation TEXT`
(at most 3) to search the same question in other languages.
Reuse one `--idempotency-key` when retrying an unknown mutation outcome.

## MCP adapter

The adapter uses the official TypeScript MCP server SDK. It stays outside Portable
Core and reaches Lore only through the TypeScript SDK. It has two transports.

For stdio, start it with the shared environment above:

```bash
bun --no-env-file packages/mcp/dist/bin.js
```

For Streamable HTTP, connect the MCP host to `POST /api/v1/mcp` on the Lore server.
Send an Agent token in `Authorization: Bearer lore_agent_…` and the Workspace in
`x-lore-workspace-id`. The endpoint is stateless and refuses a human credential.
Each tool call goes through the API in process, with the same authorization and
RLS as a direct request from that Agent.

It exposes:

- `lore_list`, `lore_search`, and `lore_get` as read-only Memory tools; `lore_search`,
  `lore_search_evidence`, and `lore_retrieve_context` tell the agent to send the
  question in each other language the Workspace may hold (`translations`, or
  `memoryTranslations` for a context packet);
- `lore_search_evidence` as separate read-only retrieval of original Observation excerpts;
- `lore_index_evidence` to build one Episode's lexical index, idempotently;
- read-only `lore_read_evidence` to read the Observations that given Memories cite,
  `lore_cite_evidence` to cite them, and destructive `lore_uncite_evidence`;
- `lore_observe` to durably record a bounded, non-canonical Episode;
- `lore_remember` as a non-destructive mutation tool; it and `lore_update` and
  `lore_propose` tell the agent to send an English `gloss` whenever the content is
  not in English, and an `occurredAt` whenever the content records an event, a
  change, or something said at a known time;
- `lore_propose` as a non-destructive submission for explicit human review;
- `lore_update` as destructive because it may replace content, title, gloss,
  occurredAt, metadata, or visibility (`title: null`, `gloss: null`, or
  `occurredAt: null` removes one);
- `lore_forget` as an explicitly destructive tool;
- `lore_link` as a destructive, idempotent Memory Link write by natural key
  (destructive because it replaces an existing Link's weight and metadata), and
  `lore_unlink` as its separate destructive deletion, so a host can gate the two
  independently, and `lore_links` as the read-only list of one Memory's Links (at
  most 50 per call, each Link's metadata bounded to 1,000 characters);
- `lore_retrieve_context` as the read-only joint Memory/Code orchestration tool;
- `lore_code_search`, `lore_code_dependencies`, and `lore_code_index_status` as
  bounded exact-revision Code reads;
- `lore_code_index` to queue one exact commit from an operator-configured source;
- `lore_code_evidence_list`, `lore_code_evidence_cite`, and
  `lore_code_evidence_revalidate` as the separate typed Memory/Code evidence family.

The Workspace id is process configuration, not tool input, so a model cannot ask
the adapter to cross a Workspace boundary. Returned Memory objects omit internal
top-level Workspace, owner User, and creating Agent ids, and returned Links omit their
Workspace id. Lore still applies the credential's
read/write grant and RLS to every operation. The adapter neither stores nor logs
the credential, Memory content, or query text.

`lore_retrieve_context` accepts one question plus optional `repositoryKey` and
full 40/64-character `commitOid`; those two Code selectors must be supplied
together. `route=auto` applies Lore's versioned deterministic route policy, while
an agent that already knows the question needs both stores may request
`route=both`. Optional `memoryQuery` and `codeQuery` let the calling agent supply
channel-specific search terms without changing the original routing question;
the receipt records the exact queries used. Optional `memoryTranslations` carry the
Memory query in other languages; the receipt does not repeat them. The server performs authorized Memory
retrieval, exact-revision Code retrieval, and side-effect-free citation assessment
in one request. For a routed change question, `joint-memory-code-v2` also compares
bounded direct dependencies for up to five resolved citations, with at most 25
edges per citation. Dependency targets are fingerprinted across their complete
logical declaration chunk sequence. `unknown` and `possibly_affected` are explicit
outcomes when a historical generation, target resolution, or complete bounded
traversal is unavailable; they do not mean unchanged. Its response
keeps `memories`, `code`, `anchors`, `conflicts`, and the retrieval `receipt`
separate. It does not write Memory or persisted Code Evidence state.

One Memory is a bounded canonical knowledge record, not a document container. Keep
it at or below the recommended 8,000 Unicode characters; Lore rejects content over
32,000 characters or 64 derived chunks across direct writes, Proposals, and
imports. Record longer source material as `document_fragment` Observations in a
document Episode, then cite that evidence from a reviewed Proposal.

Lore derives non-overlapping chunks of at most 1,200 Unicode code points. They
preserve formatting and reconstruct the Memory exactly while preferring structural
boundaries; `lore-memory-chunking-v2` is exposed by `/api/v1/capabilities`.
Consumers should use returned evidence and the bounded neighbor policy rather than
assuming whitespace-normalized chunks or adding hidden overlap.

Self-host operators enable indexing by setting a server-side registry, for example:

```bash
export LORE_CODE_REPOSITORIES='{"corespeed/lore":{"displayName":"Lore","repositoryPath":"/absolute/path/to/lore","workspaceIds":["<workspace-uuid>"]}}'
```

`workspaceIds` names the Workspaces whose Actors may enqueue and index that
repository. It does not gate reads: a Workspace keeps searching the Code it indexed
earlier (see [binding existing repositories](operations.md#binding-existing-repositories-after-a-proxy-mode-upgrade)).
An entry without it is served only when `AUTH_MODE` is `password` or
`none` (a single operator); in `proxy` mode it is ignored with a server-side
warning, so a multi-user deployment must bind every repository. A Workspace outside
the binding gets the same "not configured" error as an unknown key. The maintenance
worker reads the same variable and resolves paths from it rather than from the job.
A job whose key that worker does not serve to the job's Workspace retries rather
than ending, and an invalid value disables only the worker's Code Indexing.

Poll `lore_code_index_status` (or `GET /api/v1/code/index-jobs/{id}`) for `dead`. A dead job re-arms
when you enqueue the same commit again at least 15 minutes after it died; a
`cancelled` job re-arms at once. Inside the cooldown, enqueue returns the dead job
unchanged with its `lastError`.

The model supplies `repositoryKey` and a full 40/64-character commit OID. It cannot
supply or discover `repositoryPath`; an empty registry disables enqueue. Native
Git and AST work runs in the Bun maintenance worker, never in the MCP or
Cloudflare request bundle.

`lore_code_dependencies` accepts exactly one `symbol` or `path` plus
`direction=callers|callees`. Results are capped at 200 and report `truncated`.
Static targets remain explicitly `resolved`, `ambiguous`, or `unresolved`; clients
must not treat an unresolved target as proof that no runtime dependency exists.

MCP output has an independent 128,000-character structured-output ceiling. List
uses bounded content previews, search returns bounded evidence without duplicating
full Memory content, and detail/mutation responses mark `contentTruncated` or
`metadataTruncated` when a value cannot safely fit. List and search rows cut a long
title or gloss and mark `titleTruncated` or `glossTruncated`; detail and mutation
responses return both whole. `lore_code_search`,
`lore_retrieve_context`, and `lore_code_dependencies` share the ceiling across the
items one call returns: each excerpt gets an equal share of the characters left,
and items that still cannot fit are dropped from the end and reported with
`truncated: true`, so a request within the tool limits is never rejected for size.
Metadata inputs have one bound, the same 100,000 serialized characters the HTTP
Memory schemas enforce with Zod JSON validation; neither surface limits nesting
depth or value count separately.

The five Memory and Episode mutation tools `lore_observe`, `lore_remember`,
`lore_propose`, `lore_update`, and `lore_forget` accept an optional `idempotencyKey`
of 1 to 128 visible ASCII characters, the HTTP `Idempotency-Key` rule; the adapter
and SDK reject any other key before sending the request. A caller retrying an
operation after losing the response must reuse the same key; omitting it creates a
fresh operation. `lore_link` and `lore_unlink` take no key: a Link's natural key
already makes a retry safe. `lore_index_evidence`, `lore_cite_evidence`, and
`lore_uncite_evidence` take none either: repeating them changes nothing.

AutoDream is not part of this adapter. A future AutoDream process must remain an
explicit opt-in extension outside Portable Core; it may record Observations and
submit a Memory Proposal, but must not silently persist summaries, merges, or
insights into Memory core. Observation content remains until an explicit Episode
forget. Pending and reviewed Proposal content expires after 30 days.
