# Agent conventions — Lore

This file holds the detailed conventions for each area of Lore. They are part of
the agent instructions in [`AGENTS.md`](../AGENTS.md), and they are project
requirements. `AGENTS.md` keeps the rules that apply to the whole project. Its
"Reference topics" table shows the section that covers each area.

- Before you change or review an area, read its section in this file.
- When a change makes a rule in this file incorrect, update the rule in the same PR,
  and its summary in `AGENTS.md` if there is one.
- Do not copy details from this file into `AGENTS.md`. Agents load `AGENTS.md`
  into each session. Codex reads only its first 32 KiB, so a test keeps it at or
  under 30 KiB (`tests/docs/agent-instructions.test.ts`).

## Contents

- [Engine and host boundary](#engine-and-host-boundary)
- [Target module seams](#target-module-seams)
- [Schema migrations and revisions](#schema-migrations-and-revisions)
- [Memory content and chunking](#memory-content-and-chunking)
- [Code Index, Code Evidence, and context packets](#code-index-code-evidence-and-context-packets)
- [Workspaces, Agents, API routes, and the public contract](#workspaces-agents-api-routes-and-the-public-contract)
- [Browser shell, cache, and import boundaries](#browser-shell-cache-and-import-boundaries)
- [Memory Markdown rendering](#memory-markdown-rendering)
- [Graph and Memory Links](#graph-and-memory-links)
- [Embedding maintenance](#embedding-maintenance)
- [Memory Proposals and Episodes](#memory-proposals-and-episodes)
- [Providers, search, reranking, and retrieval knobs](#providers-search-reranking-and-retrieval-knobs)
- [Deployment, observability, and the local service](#deployment-observability-and-the-local-service)
- [Benchmark and evaluation](#benchmark-and-evaluation)
- [Toolchain, tests, and pull requests](#toolchain-tests-and-pull-requests)

## Engine and host boundary

- **lore core** — `packages/lore-core` (`@corespeed/lore-core`) is the
  reusable memory engine: Memory CRUD + hybrid retrieval, content bounds,
  chunking v2, Memory Links/graph reads, leased embedding maintenance,
  the driver-free `PostgresDatabase` seam, the optional Episode/Observation capability group
  (`./episodes`), embedding/reranking/query-planning capability interfaces,
  and a host-pluggable schema-contract test kit (`./testing`). Factories bind a
  `MemoryStorageContext`; methods take no Actor. The host initializes and
  authorizes every storage transaction. Host-baked invariants are module
  options: `embeddingDimensions` (lore oss pins 1024) and
  `defaultMemoryScope` (lore oss keeps "shared").
  **Core owns its SQL; the host owns connections** (Yunpeng, 2026-10-03). Core
  imports no database driver (`biome.json` denies `pg`, `pg/**`, and
  `pg-cloudflare` under `packages/lore-core`), and OSS's `pg` adapters live in
  `src/server/database/postgres.ts`. A `PostgresTransaction` has four members:
  `query`; `batch(statements, { commit })`, which sends statements whose inputs
  are already known without waiting between them (pg 8.23 pipelining) while
  PostgreSQL still runs them in order, each with its own READ COMMITTED snapshot,
  and rethrows the first failure in statement order, `commit` sending COMMIT
  behind them so a whole read costs one network wait and nothing may run
  afterwards; `setLocal`, whose pending settings (role included) travel in one
  statement ahead of the next; and `afterCommit`, whose effects run once COMMIT
  succeeded and never after a rollback. Every adapter builds on
  `transactionHandle(send)`, which sends `BEGIN` and pending settings with the
  first statement; PGlite hosts use `managedTransactionDatabase` (`./testing`'s
  `testDatabase` wraps it). A wrapper that observes, delays, or fails statements
  must go through `transactionThrough`, which feeds batched statements through its
  `query` one at a time, and must not query after the callback returns: the engine
  may already have committed inside its last batch. The single-Memory write
  primitives take `{ commit }` to commit in their final batch, which OSS passes
  when no idempotency ledger row is left to complete. An update is one locking
  read, which also reads the stored chunks when content is given, and one final
  batch, and it writes only what differs: when content, scope, title, gloss,
  occurredAt, and metadata all equal the locked row it writes nothing (same version, `updatedAt`, and ETag; no
  event, no job; a keyed no-op still completes its ledger row with that body).
  Content changes are re-chunked in TypeScript and compared with the stored chunks
  by ordinal, so only differing ordinals and the removed tail are deleted and
  inserted (`lore_app` has no UPDATE on `memory_chunks`), and unchanged chunks keep
  their ids and vectors; a prepend still re-embeds everything after it. Scope,
  title, gloss, occurredAt, and metadata changes never touch chunks. An occurredAt is
  compared as an instant in the locking read, so the same time written with another
  offset changes nothing. A job for the new version is queued only
  when some chunk lacks a vector in the serving generation; older-version jobs are
  cancelled at claim (`scripts/checks/smoke-memory-core.ts` commits an update while
  an older version's provider call is in flight on PostgreSQL). Memory Proposal
  acceptance passes `versionUnchanged`, because its review trigger accepts an
  update receipt only at `base_memory_version + 1`.
  `packages/lore-core/tests/transaction-handle.test.ts` pins the seam and each
  engine operation's statements and network waits.
  **It is a package to enforce a boundary, not to ship an artifact.** It is
  `private`, has no build script and no `files`/`main`/`types`, `exports` points
  straight at `./src`, and `build:packages`/`packages:smoke` cover only the SDK,
  CLI, and MCP. What the directory buys is two independent proofs that the engine
  does not know its host: its own `tsconfig.json` has no `@/*` mapping, so a
  reverse import into OSS cannot compile, and `biome.json` denies it OSS paths,
  host frameworks, Zod, and every concrete model SDK. Keep both — neither one
  catches everything the other does. It is also held to the union strictness of
  its hosts (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), which the
  application is not, and CI runs `bun run --cwd packages/lore-core check` as its
  own gate against a minimal PGlite schema with no identity tables. Its storage
  dependency is written down: `packages/lore-core/src/schema-contract.ts` lists, per
  capability group (`memory`, `graph`, `maintenance`, `episodes`), every table with
  the columns the engine reads and inserts, the generated columns its lexical
  channels read, the unique keys its ON CONFLICT clauses target, the cascading
  foreign keys its deletes rely on, plus types, `lore.*` function signatures, enum
  labels and compared values, and transaction settings.
  `packages/lore-core/tests/schema-contract.test.ts` scans the engine source and
  fails when a table, function, setting, INSERT column list, or ON CONFLICT target
  differs from the contract; read-only column lists are kept by hand.
  `missingSchemaContract` (`./testing`) checks a schema's catalog against named
  groups, including defaults for every NOT NULL column the engine does not insert;
  an ON CONFLICT key counts only as a whole, non-partial unique index on plain
  columns, since an expression or partial index cannot match the target. The
  independent-host fixture provides `memory` and `graph`
  and runs CRUD, retrieval, Links, batch inserts, and forget with no identity
  tables; `tests/core/schema-contract.test.ts` proves the lore oss schema provides
  all four groups. OSS writes no engine table directly: forget, batch import, and
  batch Links go through `forgetMemoryInTransaction`, `insertMemoriesInTransaction`
  (fresh host-generated ids, never an archive's: a collision with an invisible
  Memory would reveal it), and `insertMemoryLinksInTransaction`, and core errors
  carry no HTTP status. lore oss's own
  run of the engine contract suite against its migration chain and identity model
  is `tests/core/contract.test.ts`, part of the application tests; no file under
  `packages/lore-core` may import a repository file outside that package. In-repo it is
  consumed as workspace TypeScript source (root tsconfig paths, vitest aliases,
  Next `transpilePackages`), never as a built dependency.
  **Distribution is an upstream/fork convention** (Yunpeng, 2026-09-15):
  CoreSpeed HaaS retains its existing `packages/memory-core` vendored fork;
  the planned cutover to a verbatim `packages/lore-core` copy was cancelled.
  Lore changes land here; HaaS ports selected changes manually and records their
  provenance. Do not require an automatic same-task mirror or assume semantic
  identity between the packages. npm publishing remains out of scope, so
  "reusable engine" names the dependency direction, not a shipped package.
- **lore oss** — everything else in this repository: identity/tenancy,
  request context and authorization, request idempotency, HTTP/OpenAPI,
  TypeScript SDK/CLI/MCP, web UI, Memory Proposals
  (`src/modules/proposals/service.ts`, layered on the engine's exported
  `createMemoryMutationPrimitives`), code-aware memory, portability,
  evaluation, deployment profiles, and concrete model adapters under
  `src/server/providers`. The adapters, model SDK dependencies, model-specific
  protocols, defaults, environment parsing, and provider factories belong to OSS;
  the engine accepts injected capabilities. See `docs/architecture.md` for this
  dependency contract.
- `src/server/auth/actor-context.ts` owns OSS Actor identity;
  `src/server/database/memory-storage.ts` binds it inside every engine transaction,
  and `src/server/database/postgres.ts` selects OSS roles. The Memory, Graph, and
  Episode modules under `src/modules` enforce product policy and map engine storage
  keys to the unchanged Workspace/User/Agent wire fields. Core storage and retrieval
  remain in `packages/lore-core`; see `docs/architecture.md` for the split;
- lore-core owns the **domain contract**: the model, its types, and its input rules.
  It exports them without Zod (the user's 2026-09-26 decision): `as const`
  vocabularies (`MEMORY_SCOPES`, `EPISODE_KINDS`, `OBSERVATION_KINDS`), limit
  objects that name their counting unit (`MEMORY_CONTENT_LIMITS`,
  `MEMORY_METADATA_LIMITS`, `MEMORY_LIST_LIMITS`, `MEMORY_SEARCH_LIMITS`,
  `MEMORY_GRAPH_LIMITS`, `MEMORY_LINK_LIMITS`), and plain validators
  (`validateMemoryMetadata`, `validateMemoryScope`, `validateMemoryLink`,
  `normalizedEpisode`, …). Every engine rule on request input throws `LoreValidationError`
  (`packages/lore-core/src/validation.ts`), which names the failing `field`;
  `src/server/api/errors.ts` maps that one class to 400 `invalid_request`, so OSS
  routes check wire shapes only and never restate an engine rule. The engine
  refuses an out-of-range value — a list/search/Graph limit, an offset, an
  over-long query or Link kind, a Link weight outside `[0,1]` or one PostgreSQL
  `real` would round to zero (an exported `1e-45` still imports), metadata with a NUL
  or unpaired surrogate — and never clamps or trims it into range; Links are stored
  exactly as given. Deployment tuning options (reranking weights, candidate budgets)
  are operator configuration, not request input, and keep their documented bounds. OSS derives its wire
  contract from these exports: Zod `z.enum(MEMORY_SCOPES)` and a metadata refine
  that calls the engine validator (`src/server/api/shared-schemas.ts`), OpenAPI
  enums and bounds from the same constants, and OSS-owned vocabularies defined once
  in their module (`src/modules/code/evidence-contract.ts`, the Context policy
  tuples, `src/modules/proposals/limits.ts`, `src/modules/evaluations/limits.ts`).
  A compile-time test holds the Zod `Memory`, the engine-derived service `Memory`,
  and the SDK `Memory` to one field set;

## Target module seams

Prefer a small number of deep modules whose interfaces are also their test
surfaces:

- **Identity module:** authenticate credentials/claims and resolve a User.
- **Workspace access module:** select the active Workspace and validate Membership
  or Agent grant.
- **Memory module:** remember, retrieve, search, update, and forget while hiding
  chunking, chunk reuse, indexing, and provenance.
- **Observation module:** atomically record, list, retrieve, and explicitly forget
  bounded immutable Episodes while keeping their Observations outside canonical
  Memory retrieval and enforcing the same owner/scope/RLS rules.
- **Code Index module:** atomically index an immutable repository revision and
  search its RLS-visible Code Artifacts while hiding language detection, AST
  traversal, structural splitting, symbol breadcrumbs, parser recovery, formatted
  fallback, exact Git object reads, complete manifest accounting, hashing, and
  revision-conflict handling. Native Git access and parsing are Bun indexing
  concerns, not Cloudflare request-path dependencies.
- **Code Dependency Graph module:** return bounded callers/callees from one exact
  active Code Index Generation while hiding edge storage, path-versus-symbol
  subject resolution, ambiguity handling, and RLS-safe traversal.
- **Graph module:** return visible Memory nodes, durable Memory Links, and derived
  affinities while guaranteeing that every relationship endpoint is present in the
  same authorized read model.
- **Maintenance module:** claim versioned embedding jobs with a short lease, update
  only the claimed generation's vectors, retry provider failures deterministically,
  discover stale deployment-wide embedding spaces, activate exact-coverage builds,
  and prune expired retiring generations without exposing job state to request actors.
- **Portability module:** produce checksummed Actor-visible Workspace archives and
  perform validated, dry-runnable, explicitly owner-remapped imports.
- **Operations module:** expose bounded capabilities/readiness state. Liveness is
  process-only; readiness validates DB/role/schema/vector/RLS, while embedding
  failure or the absence of an active/retiring generation matching the configured
  provider/model/dimensions/revision is degraded because lexical retrieval —
  English FTS plus the CJK substring channel — remains available.
- **Evaluation module:** run a versioned suite and return quality, isolation,
  latency, and cost results without mutating production Memories.

## Schema migrations and revisions

The relational model centers on:

- `users`, `identities`, `workspaces`, `memberships`;
- `agents`, `agent_workspace_grants`, `agent_credentials`;
- `memories`, `memory_chunks`, `memory_links`, Memory Proposals/evidence, and
  embedding/index state;
- `episodes` and `observations` for durable non-canonical evidence, and
  `memory_observation_evidence` for a Memory's citations of them;
- `code_repositories`, `code_revisions`, `code_revision_files`,
  `code_index_generations`, `code_artifact_payloads`, `code_symbol_sets`,
  `code_symbol_payloads`, `code_dependency_sets`, `code_dependency_payloads`,
  `code_artifacts`, and `code_dependency_edges` for rebuildable, revision-bound
  code evidence;
- `code_index_jobs` for leased, bounded-attempt indexing and `memory_code_evidence` for
  typed durable citation anchors;
- `evaluation_suites`, `evaluation_cases`, `evaluation_runs`, and
  `evaluation_results`.

Readiness and restore verification derive RLS coverage from pg_catalog: every
public table except `lore_system_state`, `lore_schema_migrations`, and tables
owned by an extension (`pg_depend` `deptype = 'e'`, e.g. PostGIS
`spatial_ref_sys`) must enable RLS, so a new table cannot be forgotten by a
hand-kept list; every `REQUIRED_TENANT_TABLES` entry must still exist with RLS
whoever owns it.

- the `0001_v1_baseline.sql` migration defines identity, tenancy,
  user-private Agents, Memory/chunks/links, pgvector
  state, versioned Evaluation tables, leased embedding jobs, replay-safe mutations,
  a content-free event outbox, Workspace portability, embedding generations, Agent
  lifecycle, owner-private Memory Proposals, and immutable Episode/Observation
  evidence with RLS, plus revision-bound Code Repositories/Revisions/Index
  Generations/Artifacts as rebuildable AST-aware evidence;
  `0002_drop_memory_chunks_search_indexes.sql` removes the two `memory_chunks`
  FTS GIN indexes that the RLS request path can never use, and
  `0003_drop_memory_chunks_entity_aliases_index.sql` removes the entity-aliases
  GIN on the same proof (`arraycontains` is equally non-leakproof; the
  generated column stays for the scan predicate).
  `0004_job_lifecycle_and_agent_provenance.sql` lets Agent deletion clear Code
  Evidence provenance, retires exhausted Code Index leases as dead, re-arms
  dead/cancelled/orphaned Code Index jobs through `lore.enqueue_code_index_job`
  (a dead job only 15 minutes after it died), decides requester authority for
  both claim and re-arm with one `lore.code_index_requester_can_run`, cancels a
  disabled or deleted Agent's unfinished Code Index jobs, serializes generation
  activation per revision instead of a table lock, revokes maintenance UPDATE on
  `memory_chunks`, adds `lore.requeue_dead_memory_embedding_jobs`, and evaluates
  the Memory/chunk/embedding/link read check once per statement via
  `(SELECT lore.can_read_workspace(lore.current_workspace_id()))`; its policy
  rewrite briefly takes ACCESS EXCLUSIVE on those four tables under a 5s
  `lock_timeout`, so a busy deploy may need a retry. Once, and before that policy
  rewrite so its `code_revision_files` scan never extends the lock, it also
  cancels unfinished jobs of any indexer revision other than v7 through
  `lore.cancel_superseded_code_index_jobs` (a processing job only once its lease
  is past the one-hour maximum) and deletes never-ready revisions that recorded a
  BOM-only blob as indexed and are cited by no Code Evidence; that v7 literal must
  match `CODE_INDEX_REVISION` when 0004 ships. The function takes the retired
  revisions explicitly. The self-host maintenance sweep calls it with
  `SUPERSEDED_CODE_INDEX_REVISIONS` (`src/modules/code/indexing/protocol.ts`)
  whenever Code Indexing is enabled, so jobs an older app instance enqueues during
  a rolling deploy are cancelled too, while a revision the worker does not know,
  such as a newer release's, is never cancelled. Append the previous value to that
  list whenever `CODE_INDEX_REVISION` is bumped.
  `0005_create_replay_indexes_concurrently.sql` builds the five
  `request_idempotency_records` replay-scrub partial expression indexes and
  `memory_import_provenance_import_idx` with `CREATE INDEX CONCURRENTLY`, so
  idempotent writes never wait on the build. Each index is dropped (`DROP INDEX
  CONCURRENTLY IF EXISTS`) and then built, so a rerun after a stopped build
  replaces any `INVALID` leftover. The baseline forget triggers find replay bodies
  by those JSON keys (`{memory,id}`, `{proposal,id}`, `{proposal,targetMemoryId}`,
  `{proposal,acceptedMemoryId}`, `{episode,id}`). Moving that scrub to explicit
  subject columns is a two-release migration, and this release is the first:
  `0007_add_replay_subject_columns.sql` adds `subject_memory_id`,
  `subject_proposal_id`, `proposal_target_memory_id`, `proposal_accepted_memory_id`,
  and `subject_episode_id` (catalog-only; existing rows are not rewritten, because a
  backfill under ADD COLUMN's ACCESS EXCLUSIVE lock would block every idempotent write
  and the JSON-path triggers already scrub those rows), plus a ledger trigger that
  clears them whenever a row returns to `in_progress`, so an older instance reclaiming
  an expired key cannot leave a stale subject behind;
  `0008_index_replay_subjects_concurrently.sql` indexes them concurrently; and
  `0009_scrub_replays_by_subject.sql` then adds one BEFORE/AFTER DELETE trigger per
  subject table that scrubs by column. The triggers come after their indexes, so no
  forget scans the ledger, and 0009 locks episodes, memories, and memory_proposals, in
  the order Agent deletion's foreign keys and forget reach them, but never the ledger,
  which every keyed write locks first: a migration holding a subject table while it
  waits for the ledger deadlocks with them. A rare three-way collision with a Proposal's
  evidence check and a concurrent forget or update of that evidence can still abort one
  side with a retryable deadlock error. `tests/server/replay-subject-upgrade.test.ts`
  checks the tables each migration locks and the order 0009 creates its triggers in. `completeMutation` writes the columns from its `ReplayBody`, the only type it
  accepts (`completionStatement` also takes a `SqlReplayBody`, a body PostgreSQL
  builds from the row the same batch just wrote, so a keyed Memory write completes
  its ledger row in the write's own batch; `writtenMemoryReplayBody` is
  `memoryFromRow` in SQL, and tests hold a replay equal to the first response; because
  write authority can be revoked between a write's lock and its write, which then
  matches no row, and a re-read cannot tell (the same policy may hide the row), the
  engine's write statement records what it did in the transaction-local setting
  `lore.memory_write` (`MEMORY_WRITE_SETTING`, listed in the schema contract), and
  `conditionalCompletionStatements` takes the outcome and body from that record,
  `not_found` when it is empty, as `tests/server/replay-write-race.test.ts` proves for
  narrowed and revoked grants), and `tests/server/replay-scrub.test.ts` proves each scrub alone, by
  content. The JSON-path triggers and their 0005 indexes stay until the second
  release, because app instances older than revision 7 still write rows without the
  columns during a rolling deploy; until then renaming a replayed key still needs a
  forward migration. The second release, once every instance writes the columns and
  the 24-hour ledger has turned over, drops the JSON-path scrub from
  `lore.append_memory_event`, `lore.remove_proposals_for_deleted_memory`,
  `lore.scrub_deleted_episode_replay`, and `lore.scrub_deleted_memory_proposal`, with
  the five 0005 expression indexes. Rows written before revision 7, or by an older
  instance since, have NULL columns, and expired rows stay until the maintenance sweep
  deletes them, so that migration must first derive the columns of every completed row
  that lacks them (or delete expired rows) rather than trust that the sweep ran, and do
  it outside any ACCESS EXCLUSIVE lock.
  Services report a `MutationOutcome`
  (`created`/`ok`/`deleted`/`not_found`), never an HTTP status, and replay derives
  its response from the stored body alone. The ledger's `response_status` is still
  written, from the outcome, only because older instances require it on replay; the
  second release stops writing it and drops it, relaxing
  `request_idempotency_records_check` first.
  `0006_publish_memory_link_capabilities.sql` replaces
  `lore.portable_core_capabilities()` with the baseline body plus the `memoryLinks`
  feature and the Link bounds (`memoryLinkMetadataCharacters`,
  `memoryLinkKindsPerPair`, `memoryLinksPerSource`, `memoryLinksPerTarget`,
  `memoryLinksPerOwner`, `memoryLinkList`, `graphLinks`); `CREATE OR REPLACE` keeps
  its grants.
  `0010_partial_embedding_claims_and_chunk_cleanup.sql` (transactional, 5s
  `lock_timeout`) drops the baseline's unused `memory_chunks` embedding columns
  (`embedding`, `embedding_provider`, `embedding_model`, `embedding_revision`,
  `embedded_at`, with their CHECK and HNSW index; vectors live only in
  `memory_chunk_embeddings`), drops the `memory_chunks_update` policy and revokes
  `lore_app` UPDATE on `memory_chunks` (chunks are only inserted and deleted), makes
  `lore.claim_memory_embedding_job` return only the chunks lacking a vector in the
  job's generation, makes forget's `lore.append_memory_event` record a
  `memory_link.deleted` event for each outbound Link (the cascade's Link trigger
  finds no source and records only inbound ones; the JSON-path replay scrub stays
  verbatim), makes `lore.authenticate_agent_credential` write `last_used_at` only
  when it is NULL or over 60 seconds old (the age is in the UPDATE predicate; every
  access check still runs on every call), and adds `lore_system_state.compatible_from`,
  published by `lore.portable_core_capabilities()` as `compatibleFrom`. It takes
  ACCESS EXCLUSIVE on `memory_chunks` first and `lore_system_state` last, never
  `memories`. `0011_trim_memory_indexes_concurrently.sql` (`transaction:false`) builds
  `memory_chunk_embeddings_chunk_idx (chunk_id)`, which the chunk→vector cascade
  lacked, and drops `memories_metadata_gin_idx` and `memory_links_workspace_source_idx`
  (a strict prefix of the Link natural key). Both keep `compatible_from = 9`, but only a
  revision-9 release with compatible-range readiness stays ready across them; one from
  before it requires exact equality, so that readiness release ships alone, everywhere,
  before `0010` runs (docs/operations.md).
  `0012_lexical_candidates.sql` adds `btree_gin`, `lore.extract_cjk_grams`, and
  `lore.lexical_candidates`, a SECURITY DEFINER function (EXECUTE: `lore_app` only,
  `search_path` pinned) that runs the five lexical channels with the
  `memories_select` predicate and returns chunk ids and per-channel ranks only;
  `0013_index_lexical_channels_concurrently.sql` (`transaction:false`) builds the
  Workspace-leading GINs it probes (`search_vector`, `search_vector_english`,
  `entity_aliases`, and the expression `lore.extract_cjk_grams(content)`). Both keep
  `compatible_from = 9`: they add objects older instances never name, and the CJK
  index is an expression index because a stored generated column would rewrite
  `memory_chunks` under ACCESS EXCLUSIVE. Until 0013 commits the function answers
  the same candidates by scanning.
  `0014_memory_observation_evidence.sql` (transactional, 5s `lock_timeout`) adds
  `memory_observation_evidence`, a Memory's citation of an Observation it came from,
  ids only. RLS shows a row only while both its Memory and its Observation's Episode
  are visible; an insert needs Memory write authority and a visible Observation and
  records the citing Actor; `lore_app` may SELECT, INSERT, and DELETE, never UPDATE.
  Forgetting either side cascades. Its foreign keys are added agents, users,
  observations, memories, the order Agent deletion locks them, so it cannot deadlock
  with request paths. It keeps `compatible_from = 9`: older instances never name it.
  `0015_memory_titles_and_glosses.sql` (transactional, 5s `lock_timeout`) adds
  `memories.title` and `memories.gloss` and their Proposal counterparts
  (`proposed_title`/`changes_title`, `proposed_gloss`/`changes_gloss`) with NOT VALID
  CHECKs (`memories_title_check` and `memories_gloss_check` restate
  `validateMemoryTitle` and `validateMemoryGloss`), rebuilds `memory_proposals_check1`
  so a title-only or gloss-only update is a Proposal, adds
  `lore.memory_name_text(title, gloss)` (IMMUTABLE, `lore_app` only), and replaces
  `lore.append_memory_event` (both among `changed_fields`),
  `lore.protect_memory_proposal_review` (immutability and receipt match),
  `lore.lexical_candidates` (four name channels, same signature), and
  `lore.portable_core_capabilities()` (`memoryTitles`, `memoryGlosses`, and both
  bounds). It adds a 17-argument `lore.submit_memory_proposal` and keeps the
  13-argument one for older instances. `0016_backfill_memory_titles.sql` copies each
  string `metadata.title`, trimmed with JavaScript's `trim` set, into an empty title
  when it obeys the rule, advances that Memory's version (not `updated_at`), moves its
  waiting embedding jobs to the new version so a claim does not cancel them, and
  validates the CHECKs; nothing is copied into a gloss. It judges and reads each row
  in one UPDATE on `memories`, never through a join of its own snapshot, so a request
  that commits while the copy waits on its row wins: READ COMMITTED re-checks the
  latest row. `bun run smoke:title-backfill` proves it on PostgreSQL in CI. `0017_index_memory_names_concurrently.sql`
  (`transaction:false`) builds the Workspace-leading name GINs over
  `lore.memory_name_text(title, gloss)`. All three keep `compatible_from = 9`: an
  older instance writes neither field, keeps both on update, and fuses the name
  channels it now receives; the review guard refuses its acceptance of a Proposal
  that sets either. `tests/server/memory-title-upgrade.test.ts` upgrades a
  revision-14 database with data and runs a revision-14 application's statements
  against it.
  `0018_memory_occurred_at.sql` (transactional, 5s `lock_timeout`) adds
  `memories.occurred_at`, when the event or statement a Memory records happened, and
  its Proposal counterparts (`proposed_occurred_at`/`changes_occurred_at`) with NOT
  VALID CHECKs (`memories_occurred_at_check` and
  `memory_proposals_proposed_occurred_at_check` restate the range of
  `validateMemoryOccurredAt`), rebuilds `memory_proposals_check1` so an
  occurredAt-only update is a Proposal, and replaces `lore.append_memory_event`
  (`occurred_at` among `changed_fields`), `lore.protect_memory_proposal_review`
  (immutability and receipt match), and `lore.portable_core_capabilities()`
  (`memoryOccurredAt`). It adds a 19-argument `lore.submit_memory_proposal` and keeps
  the 13- and 17-argument ones. `0019_validate_memory_occurred_at.sql` validates the
  CHECKs under SHARE UPDATE EXCLUSIVE. Both keep `compatible_from = 9`: an older
  instance writes no time, keeps it on update, and the review guard refuses its
  acceptance of a Proposal that sets one. `tests/server/memory-occurred-at-upgrade.test.ts`
  upgrades a revision-17 database with data and runs a revision-17 application's
  statements against it.
  `0020_semantic_candidates.sql` adds `lore.semantic_candidates`, a SECURITY DEFINER
  function (EXECUTE: `lore_app` only, `search_path` pinned) that runs the semantic
  channel with the `memories_select` predicate and returns chunk ids and ranks only.
  It keeps `compatible_from = 9`: an older instance never names it.
  `0021_once_per_statement_read_checks.sql` (transactional, 5s `lock_timeout`)
  gives the read policies 0004 left alone the same form: `episodes`,
  `episode_evidence_chunks`, `episode_evidence_chunk_embeddings`, `memory_events`,
  `memory_import_provenance`, `memory_code_evidence`, `memory_observation_evidence`,
  `memory_proposals`, `memory_proposal_evidence`, and
  `memory_proposal_code_evidence` now check the Workspace once per statement and
  compare only the Workspace, owner, and scope for each row (Proposals: the owner,
  and a human Actor's Membership once per statement). Visibility is unchanged:
  `tests/server/read-policy-equivalence.test.ts` compares each policy with its old
  expression for Users, Agents, revoked access, and rows with missing, private,
  expired, or other-Workspace parents, and refuses a per-row membership call in
  those policies. A new read policy uses this form too. On 20k evidence chunks it
  made Episode evidence search about 2.2 times faster (hybrid 2.3 s to 1.0 s). It
  keeps `compatible_from = 9`: every Actor sees the same rows.
  `0022_episode_evidence_candidates.sql` adds `lore.episode_evidence_candidates`, a
  SECURITY DEFINER function (EXECUTE: `lore_app` only, `search_path` pinned) that
  runs the four Episode evidence channels with the `episodes_select` predicate and
  returns chunk ids and per-channel ranks only;
  `0023_index_episode_evidence_concurrently.sql` (`transaction:false`) builds the
  Workspace-leading GINs it probes (`search_vector`, `search_vector_english`, and
  `lore.extract_cjk_grams(normalize(content, NFC))`) and drops the baseline's
  single-column ones, which no request could use. Both keep `compatible_from = 9`.
  On 20k evidence chunks they took Episode evidence search from 0.48 s to 21 ms
  (lexical) and from 1.0 s to 0.15 s (hybrid).
  `0024_approximate_semantic_candidates.sql` adds a 14-argument
  `lore.semantic_candidates`: the new last argument, `exact_scan_limit`, chooses the
  exact comparison or the HNSW walk with exact fallback. A `DO` block sets
  `hnsw.iterative_scan` and `hnsw.max_scan_tuples` only on pgvector 0.8 or later,
  which define them. The 13-argument function of 0020 stays, exact, for revision-20
  through 23 instances, so `compatible_from` stays 9.
  `0025_relaxed_rarest_terms.sql` replaces `lore.lexical_candidates` (same signature)
  so the relaxed channels use at most six terms, a long query's rarest (see
  "Providers, search, reranking, and retrieval knobs"). It keeps `compatible_from = 9`.
  `tests/server/schema-revision-11-upgrade.test.ts` upgrades a revision-9 database
  with data, pins 0010's lock set, reruns a stopped 0011, and refuses a migration
  from 0010 on whose final UPDATE omits `compatible_from` (the column has no default
  that could silently carry over).
  `tests/server/schema-drift.test.ts` holds the other frozen restatements to the
  TypeScript that enforces them: every SQL enum, the content/key/path/commit-OID
  CHECK bounds, the title and gloss CHECKs (equal to their validators on every BMP
  character), the occurredAt CHECKs (equal to their validator at the edges of its
  range), and every `lore.portable_core_capabilities()` limit. Capabilities
  are served from `DEPLOYMENT_LIMITS` (`src/modules/operations/limits.ts`), which
  also generates their OpenAPI `const` values; the frozen SQL function only has to
  keep agreeing with it. Fix a failure there with a forward migration or a TypeScript
  change, never by editing an applied migration. Every new migration
  must update `lore_system_state.schema_revision` to its own version number (currently 25) —
  the wrapper's postflight fails on the mismatch otherwise — and must bump both
  `LATEST_SCHEMA_REVISION` (`scripts/database/lib/migration-preflight.ts`) and
  `LORE_SCHEMA_REVISION` (`src/modules/operations/service.ts`) in the same change: the
  wrapper tolerates an older application constant, but readiness reports a schema
  older than the application incompatible. Readiness (`schemaCompatibility`) accepts a
  newer schema only when its `compatibleFrom`, published by
  `lore.portable_core_capabilities()`, is at most the application's revision; a schema
  that publishes none (every revision through 9) serves only its own revision, and a
  malformed value fails closed. From 0010 on, `lore_system_state` carries
  `compatible_from` and every migration sets it, in the same final UPDATE as
  `schema_revision`, to the oldest application revision it
  still serves: keep it when old instances lose nothing, raise it when they would, and
  prove the choice with the old application against the migrated schema
  (docs/operations.md, "Schema compatibility and rolling deploys"). Capabilities copy
  only the fields this application publishes, so an older instance on a newer schema
  never serves fields outside its OpenAPI contract; features, like limits, come from
  `DEPLOYMENT_FEATURES`. Migration preflight still refuses a database newer than the
  application. `tests/integration/portable-core.test.ts`,
  `tests/integration/api.test.ts` pin the current revision (25), and
  `scripts/checks/smoke-memory-core.ts` checks it against `LORE_SCHEMA_REVISION`;
- dbmate 2.35 parses and applies the transactional plain-SQL migrations; it is migration tooling,
  not Lore's runtime ORM. A statement that refuses a transaction block
  (`CREATE`/`DROP INDEX CONCURRENTLY`) goes in its own `-- migrate:up
  transaction:false` migration, never in a transactional one: a plain `CREATE
  INDEX` holds SHARE and blocks every write to its table until the migration
  commits. dbmate still sends such a file as one multi-statement query, which
  PostgreSQL runs as an implicit transaction block, so `scripts/database/migrate.ts`
  applies it itself, one statement at a time, after running dbmate over a
  temporary copy of only the earlier files; running `dbmate migrate` directly
  therefore stops (safely, recording nothing) at such a migration.
  `scripts/database/lib/migration-statements.ts` splits only at a semicolon that
  ends a non-comment line and rejects dollar-quoted bodies. The file must end with
  its `schema_revision` UPDATE, which the wrapper commits in one transaction with
  the ledger row; a stopped run records nothing and the next run repeats the whole
  file, so every such index must be dropped before it is built. PGlite harnesses
  (`tests/support/memory-context.ts`, restore verification, the OSS-hosted engine
  contract test, evaluation fixtures) and `migrate-dimensions.ts` replay the chain through
  `applyMigrationChain`/`migrationQueries`; never apply a migration file with one
  `exec(fileContents)`. `pg` remains the runtime driver, owned by OSS
  (`src/server/database/postgres.ts`) behind the driver-free transaction seam in
  `packages/lore-core/src/db.ts`. The deployment wrapper serializes
  dbmate with a PostgreSQL advisory lock and stores SHA-256 values beside dbmate's
  versions in `lore_schema_migrations`. The schema is live in production
  (CoreSpeed HaaS), so the recorded baseline is frozen: never edit an applied
  migration file — its stored SHA-256 makes every existing deployment fail
  closed — and ship schema changes as new forward-only migrations instead. Keep
  migration `down` sections empty: production recovery is forward-only;

## Memory content and chunking

- `packages/lore-core/src/memory-content.ts` owns the canonical Memory content boundary. A Memory
  is one coherent knowledge record, recommended at no more than 8,000 Unicode
  characters and hard-limited to 32,000 characters and 64 derived chunks. Direct
  writes, Proposals, and imports must share this validator. It counts code points
  without building an array (the UTF-16 length bounds the count first, and counting
  stops past the limit), so a 10 MiB body or 50 MB archive cannot exhaust a Worker
  isolate before the bound refuses it; do not measure content with `Array.from`.
  Route longer raw
  documents to bounded `document_fragment` Observations in a document Episode;
  never auto-split them into canonical Memories;
- `packages/lore-core/src/memory-input.ts` owns the Memory title rule
  (`validateMemoryTitle`, `MEMORY_TITLE_LIMITS`): optional; 1 to 256 code points;
  at least one character outside the whitespace `String.prototype.trim` removes; no
  C0 or C1 control, DEL, or U+2028/U+2029, so a title is one line; stored as
  written. `memories_title_check` and `memory_proposals_proposed_title_check`
  restate it exactly. HTTP trims a title as it trims content. A title is never
  chunked or embedded, so changing one queues no embedding job; lexical search reads
  it directly. `metadata.title` is ordinary metadata (0016 copied it once). A gloss
  (`validateMemoryGloss`, `MEMORY_GLOSS_LIMITS`) is the same one-line rule under a
  512-code-point bound: an English rendering of content in another language, with
  its key terms, which the writing agent supplies (the MCP write tools ask for one
  whenever the content is not English) so English keyword search finds the Memory
  without the dense channel. Lore never generates one and cannot check its language;
  a deployment-side translation would be an opt-in extension, like any automatic
  rewriting;
- `packages/lore-core/src/memory-input.ts` also owns the occurredAt rule
  (`validateMemoryOccurredAt`, `MEMORY_OCCURRED_AT_LIMITS`): optional; an RFC 3339
  date-time with seconds and an offset (`Z` or `±HH:MM`), never a date alone or a
  time without an offset; its instant must fall in the UTC years 0001 through 9999,
  so its text always has a four-digit year. `memories_occurred_at_check` and
  `memory_proposals_proposed_occurred_at_check` restate the range. The engine keeps
  the UTC instant to the millisecond and returns it at the column's microsecond
  precision. It is when the event or statement a Memory records happened, as its
  writer states it: not when Lore recorded the Memory (`createdAt`) or last changed it
  (`updatedAt`), which for imported history is the import time. Lore never infers it
  from content; the MCP write tools ask the writing agent for one. It is never chunked
  or embedded and does not change ranking. Every Memory response carries it: list,
  detail, search hit, context packet, and archive (`lore-workspace-v4`). A keyed
  write's replay body stored before revision 18 lacks it, so the Memory service
  answers it as null (`replayedMemory`). The
  LongMemEval-S evaluation that motivated it is in the reference section "Benchmark
  and evaluation";
- `packages/lore-core/src/memory-chunking.ts` owns `lore-memory-chunking-v2`: deterministic,
  non-overlapping, maximum 1,200-code-point chunks that exactly reconstruct the
  canonical Memory while preferring paragraph, Markdown, sentence, line, and
  whitespace boundaries. Every `memory_chunks` row records the revision and
  benchmark reuse must verify it. Keep overlap in the explicit bounded neighbor
  evidence policy. A future chunking change requires a new revision, forward
  re-chunk/re-embedding migration, and versioned evaluation;

## Code Index, Code Evidence, and context packets

- Code Artifacts are derived from a versioned Code Index Generation of an exact
  immutable Code Revision, remain Workspace-scoped, and never enter canonical
  Memory. Retrieval must select the requested repository and full commit OID
  before ranking. An index refresh may
  update derived evidence but cannot silently change a Memory claim or rationale.
- Memory Code Evidence preserves an immutable historical locator, content digest,
  and masked declaration-sequence context digest even after rebuildable Artifact
  rows are pruned. Side-effect-free assessment computes freshness for retrieval;
  explicit revalidation updates only its typed state and selected target, never
  canonical Memory.
- Code search must apply Workspace, repository, and exact commit-OID predicates
  before top-k. A full Git OID may be indexed only once for one deterministic
  source/tree digest identity; authenticated/unauthenticated disagreement is a
  conflict, not an in-place rewrite. Every authenticated tree entry needs one
  persisted indexed/excluded manifest outcome under the same RLS boundary.
- Code dependency reads must select the same Workspace, repository, full commit OID,
  and active generation before traversing callers or callees. Unresolved and
  ambiguous targets remain explicit and never become guessed cross-file edges.

- `src/modules/code/indexing/service.ts` owns the revision-bound Code Index module. It accepts
  complete 40- or 64-character Git OIDs. Its trusted local-Git path resolves the
  exact commit and reads its object database rather than the working tree, binds
  an independent tree digest, and persists one typed `code_revision_files`
  manifest outcome for every tree entry. The prepared `indexRevision(files[])`
  seam is not Git-authenticated and must never be the future MCP/job ingestion
  surface or silently share one repository/OID identity with authenticated input.
  Git ingestion reuses immutable parse/chunk/dependency outputs from any RLS-visible prior
  Artifact in the same Workspace only when Git object OID, full content SHA-256,
  and `CODE_INDEX_REVISION` all match. Donors must be `ready`/`active`/`retiring`,
  or the leased job's own `building` generation. Reused dependencies come from
  each Artifact's immutable Dependency Set, never from a generation's edge overlay.
  A BOM-only blob decodes to no text and is excluded as `empty`. Reuse must
  revalidate exact source reconstruction, remap path-qualified symbol/declaration
  identities on rename, and report parsed/reused file counts. A parser/indexer revision mismatch must
  parse again. Artifact text and its content-only FTS/trigram indexes are stored
  once per Workspace, `CODE_INDEX_REVISION`, and SHA-256 in immutable
  `code_artifact_payloads`; the database verifies each text digest and each
  revision/path Artifact membership references the matching payload. Immutable
  path-free ordered Symbol Sets and Dependency Sets are likewise stored once per
  Workspace, `CODE_INDEX_REVISION`, and derivation SHA-256. Rename/current-path
  identity is projected by the Artifact membership at read time. Dependency edge
  rows retain only the source Artifact/set ordinal plus exact-generation
  resolution overlay; a database trigger proves that ordinal belongs to the
  source Artifact's Dependency Set. Artifact memberships and resolution overlays
  remain generation-local because path and target resolution may change even when
  source bytes do not. Call this content-addressed derived payload storage, not a
  fully content-addressed Code Index.
  The module rejects source/tree conflicts, extracts AST/symbol-aware Code
  Artifacts for its built-in web languages, and preserves
  bounded formatted-text fallback artifacts for unsupported or substantially
  malformed sources. Code Repositories, Revisions, Index Generations, and
  Artifacts/Artifact Symbols are Workspace/RLS-scoped, rebuildable evidence and
  never canonical Memory. Structural chunks partition source without dropping
  delimiters, keep logical `symbolKey`, declaration-level `declarationKey`, and
  `declarationChunkOrdinal` distinct, and represent destructuring as one exact
  Artifact with multiple Artifact Symbols. Its 6,000-unit bound is explicitly
  UTF-16 code units and hard fallback splits must preserve Unicode code points.
  Content-literal search preserves exact SQL wildcard semantics: queries with
  word trigrams target the `lower(content/path/symbol)` `pg_trgm` GIN indexes,
  while punctuation-only queries retain the exact revision-scoped scan and must
  remain an adversarial latency class. Caveat under audit: these tables are
  RLS-protected, and the same non-leakproof restriction proven on
  `memory_chunks` (`LIKE`/`@@` cannot be index conditions under `lore_app`)
  likely keeps these GINs off the request path too — verify before citing them
  in any latency claim. Search bounds symbol, literal, simple-FTS, and path
  channels independently under the same active generation before weighted RRF.
  Durable leased jobs are replay-safe and atomically activate a completed generation
  while retaining the prior generation as `retiring`. The leased maintenance path
  still assembles a complete revision's source, Artifacts, and dependency arrays in
  memory. It commits complete files into the `building` generation in checkpoint
  transactions of at most `CODE_INDEX_LIMITS.checkpointArtifacts` Artifacts; a
  larger single file commits alone and whole. One final transaction writes every
  dependency edge, readies, and activates the generation. A retried job reuses the
  complete files its own `building` generation already holds; no other job's
  `building` generation ever donates Artifacts. Do not call jobs bounded-memory
  resumable: resume still re-reads and re-assembles the whole revision.
  `src/modules/code/graph.ts` owns bounded exact-revision
  callers/callees reads over immutable `calls`/`imports`/`references` edges.
  It keeps file-level imports separate from symbol-level dependencies and returns
  explicit `resolved`/`ambiguous`/`unresolved` states instead of guessing between
  same-name definitions. Its stable public read is
  `GET /api/v1/code/dependencies`, surfaced through the TypeScript SDK, CLI, and
  single read-only `lore_code_dependencies` MCP tool; it accepts exactly one
  symbol or repository-relative path and caps both edges and ambiguity candidates
  at 200 with explicit truncation. `src/modules/code/evidence.ts` owns immutable typed
  Memory-to-Code anchors and explicit `current/moved/changed/deleted/ambiguous/
  `unverifiable` assessment. `assess` is side-effect-free and is the only path joint
  retrieval may use; explicit `revalidate` persists the same result and must prove
  Memory write authority from the rows returned by its RLS-filtered update. Each
  declaration anchor freezes a SHA-256 fingerprint
  of the ordered declaration chunk sequence with the cited chunk masked out. A
  changed chunk may follow its ordinal only when that surrounding sequence still
  matches; equal-count reorder/replacement must abstain as `ambiguous`. Artifact
  pruning must not delete citation anchors. Joint retrieval assesses all result
  Memories' citations in one read (`assessMemoryCitations`); after the Memory
  search, which calls providers outside any transaction, and the Code search beside
  it, every later Code read of one packet (assessment, anchored Artifacts,
  contextual impact) shares one REPEATABLE READ, READ ONLY snapshot, so a generation
  activated mid-packet cannot split them. The snapshot asks for those modes through
  `PostgresDatabase.transaction(use, { isolation, readOnly })`, which starts the
  transaction in them (`BEGIN ISOLATION LEVEL …`, or `SET TRANSACTION` as PGlite's
  first statement) before host setup runs; every wrapper must pass `options` on,
  and the packet asks for them again inside: a no-op when they took effect, applying
  them when a wrapper dropped them but host setup took no snapshot, and failing
  (500) when setup already read, so the packet never reads at READ COMMITTED;
  identity matching goes through the path-free Symbol Set payload index, not a
  suffix scan. Retrieval fetches one citation past `MAXIMUM_CONTEXT_ANCHORS`, and a
  cut list marks contextual impact `anchors:truncated`, so it is never
  `unaffected`.
  `src/modules/context/policy.ts` owns the pure versioned route/packet policy and
  `src/modules/context/retrieval.ts` owns its production read-only orchestration.
  `POST /api/v1/context/retrieve`, the TypeScript SDK, and `lore_retrieve_context`
  expose one bounded packet with separate Memory, exact-revision Code, anchor, conflict, and
  receipt fields. The joint path may call only side-effect-free evidence `assess`,
  never persisted `revalidate`; repository key and full commit OID are paired,
  Workspace remains process/header context, and repository paths stay server-only.
  The original question determines the route. Optional bounded `memoryQuery` and
  `codeQuery` are agent-planned channel queries, must pass the same authorization
  filters, and must be echoed in the receipt for reproducibility. Optional
  `memoryTranslations` (at most 3) carry the Memory query in other languages and run
  only when the packet searches Memory. The receipt does not echo them: the caller
  sent them as written, and three 10,000-character echoes would crowd Code evidence
  out of MCP's 128,000-character output.
  `planRetrievalGrounding` (`retrieval-grounding-v5`) is the pure host-side
  required/auto/off gate over the original question plus a three-state
  `repositoryContext` (`exact`, `configured`, `none`). When it returns
  `shouldClarify`, hosts must return a clarification deterministically without a
  model turn. Every plan carries a stable `reasonCode`; hosts switch on it to
  render their own copy in the user's language and must not match on the English
  `reasons` strings, which are log/receipt text. The bundled `clarification` is
  the English default, and `missing_commit_oid` and `repository_unconfigured`
  are the two codes a host must be able to present. Memory search is never a substitute for missing
  exact-revision Code context, but deliberative-recall wording or first-person-
  plural team framing keeps Memory retrieval required even when the question
  also uses generic code vocabulary ("what is our commit message convention?").
  The gate's source of truth is the import-free `src/modules/context/grounding.ts`;
  `sdk:generate` copies it verbatim into the TypeScript SDK
  (`@corespeed/lore-sdk` exports it for hosts). Gate changes must regenerate the
  SDK copy and bump the policy revision.
  `joint-memory-code-v2` keeps local anchor freshness separate from contextual
  impact. For change routes it compares at most five cited declarations across the
  cited and requested exact revisions, follows at most 25 direct callee/import/
  reference edges per declaration, and fingerprints the target's complete logical
  declaration chunk sequence. Use path-qualified symbol keys so unrelated
  same-name definitions cannot create false ambiguity. Truncation, unresolved
  targets, or missing historical generations must remain explicit `unknown` or
  `possibly_affected`; never infer `unaffected` from incomplete traversal.
  Public Code HTTP/SDK/MCP surfaces are a separate family from Memory. Indexing may
  accept only an operator-configured `repositoryKey` plus exact commit OID; never
  accept a model-supplied local path, credential, or Workspace override. Configure
  the self-host registry with `LORE_CODE_REPOSITORIES`; an empty registry disables
  public enqueue. Entries may bind `workspaceIds`, which gates enqueue and indexing,
  not reads (docs/operations.md documents finding and manually removing Code
  Repositories indexed outside a new binding; the delete cascades, and Code Evidence
  anchors survive as permanently `unverifiable`). An unbound entry is kept only
  when `AUTH_MODE` is explicitly `password` or `none` (single operator), and a
  Workspace outside a binding gets exactly the unconfigured-key 400 so the registry
  cannot be enumerated. The maintenance worker resolves repository paths from its
  own `LORE_CODE_REPOSITORIES`, never the job row's `repository_path`, and
  re-checks the binding at processing time. It does no Code Indexing with an empty
  registry, and an invalid registry disables only its Code Indexing
  (`codeRepositoriesForWorker`, content-free warning), never the sweep or
  embeddings. Failures a later attempt can outlive are `CodeIndexRetryableError`
  and keep the five-attempt retry budget with backoff: a key the worker's registry
  does not serve to the job's Workspace, a repository path that does not resolve
  yet, a commit not fetched yet, and transient Git errnos or signals. Only failures
  that repeat identically end a job `dead` on its first attempt: input validation,
  OID/content conflicts, incomplete generations, malformed trees/blobs, and the
  output bound. Persisted `last_error` replaces C0/C1 controls with U+FFFD within
  1,000 characters. Git tree paths are read from the verbatim `ls-tree -l -z`
  record, never a C-quoted `--format` `%(path)`. Re-enqueue re-arms a cancelled or
  orphaned job at once and a dead job only 15 minutes after it died
  (`dead_job_rearm_cooldown`), returning it unchanged inside the cooldown;
  disabling or deleting an Agent cancels its Code Index jobs. Keep native Git/AST parsing out of Cloudflare request bundles;
  it runs only in the Bun/self-host maintenance worker. Parser, symbol, or chunking
  changes must bump `CODE_INDEX_REVISION` so old and new Artifacts never masquerade
  as the same generation;
- code-aware Memory has exactly two human surfaces, both read-only. `MemoryView.tsx`
  renders a Memory's Code citations from `GET /api/v1/memories/{id}/code-evidence`
  and `WorkspaceOperationsView.tsx` renders this Workspace's Code Index queue from
  the bounded newest-first `GET /api/v1/code/index-jobs`. `src/modules/code/browser/evidence-presentation.ts`
  and `src/modules/code/browser/job-presentation.ts` own their pure presentation models: the six
  validation states rank `changed`/`deleted`/`ambiguous` first, job tones rank `dead`
  first, and each state is stated in words as well as tone. Repository identity in the
  browser is a `repositoryKey` plus a commit OID; the operator-configured
  `repositoryPath` is server-only and must never reach a response body or the DOM.
  Do not grow these into a code browser, a code-search UI, or a dependency-graph
  visualization — Code Artifacts are agent-facing rebuildable evidence by design;

## Workspaces, Agents, API routes, and the public contract

- the `workspaces` module owns the active-session surface: Workspace list/create
  and Memberships (`src/modules/workspaces/service.ts`) plus `GET /api/v1/actor`,
  which resolves the verified human Actor *inside* the active Workspace. The
  `agents` module (`src/modules/agents/service.ts`) owns a User's Agents, their
  Workspace grants, and issuing and revoking their credentials. `src/server/auth/`
  keeps only authentication: Identity storage, request admission, Actor context and
  its in-transaction admission (`actor-admission.ts`),
  and proving an Agent bearer token (`agent-credentials.ts`, which also defines the
  token format and stored hash the `agents` module issues). There is no separate
  `identity` module, and a four-file domain folder for one workspace-scoped endpoint
  was scaffolding, not a seam;
- `/api/workspaces`, `/api/memories`, `/api/agents`, and `/api/evaluations` are
  Hono subrouters exported directly by `src/modules/*/routes.ts` and composed by
  `src/server/api/app.ts` through `app.route()`. Route handlers call domain services
  directly; do not add handler factories or forwarding router layers.
  Next.js mounts Hono directly through `hono/vercel`;
  the application stays one Next.js service running on Bun. Cloudflare dispatches APIs directly
  to Hono on workerd;
- `src/server/api/idempotency.ts`, `src/modules/operations/maintenance.ts`,
  `src/modules/{portability,operations}/service.ts`, and `src/server/telemetry/telemetry.ts`
  own OSS replay, expired replay/event cleanup, and operational integration. A ledger
  claim takes its Workspace and actor columns from the Actor bound to the transaction
  (`lore.current_workspace_id()`, `lore.current_user_id()`, `lore.current_agent_id()`),
  never from parameters, so it travels in the admission's round trip: a keyed Memory
  write is two round trips (the admission, claim, and any locking read or delete;
  then the write, its ledger completion, and COMMIT), and an unkeyed forget one. A
  keyed forget locks the Memory with its claim and deletes in the second batch, so a
  replay deletes nothing and a reclaimed key's events carry the ledger row's id.
  Memory mutation events are database triggers in the
  same transaction as source/link writes; deletion remains hard delete and leaves
  only a content-free, expiring tombstone. `/api/v1`, `/openapi.json`, `/livez`,
  `/readyz`, `/api/v1/actor`, and `/api/v1/capabilities` are the stable operational
  surface;
- The API route handlers and canonical OpenAPI document define one public API contract.
  `packages/typescript-sdk` generates its public types from that document and owns
  the integration client used by the frontend. `packages/cli` and the
  `packages/mcp` adapter delegate API paths, Actor authentication, Workspace
  scoping, cursors, ETags, idempotency, bounded reads, and errors to that SDK. Keep
  MCP outside Portable Core and never accept a model-supplied Workspace override.
  MCP runs over stdio (`lore-mcp`, one configured Actor and Workspace) or over
  stateless Streamable HTTP at `POST /api/v1/mcp`. The HTTP endpoint takes an Agent
  token and `x-lore-workspace-id`, the same headers as the API, and refuses a human
  credential. `src/server/api/mcp.ts` resolves the Actor first, so a bad token or
  Workspace gets the API's own 403. Its tools then call the API in process through
  the SDK (`createLoreMcpHttpHandler` with the app's `fetch`), so every tool call
  passes admission, Actor resolution, and RLS as an ordinary request. It is not in
  OpenAPI, and it has no sessions: GET and DELETE answer 405. It answers every
  exchange in JSON, never SSE, so the response returns only after each tool call
  ends: Workers close the request's database when the handler returns. The SDK's
  legacy fallback streams SSE, so 2025-era requests go to a JSON-mode transport.
  `lore_link`/`lore_unlink` write and delete Memory Links by natural key, and
  `lore_links` lists one Memory's Links.
  The browser approves `lore login` through the existing Agent and Workspace grant APIs.
  Default to read access. Require the operator to select write access.
  Check both windows, their exact origins and the login state before exchanging credentials.
  Keep tokens out of URLs, logs and client settings. Store each login under its server origin.
  Local logout and server revocation are separate operations.
  `lore_code_search`, `lore_retrieve_context`, and `lore_code_dependencies` fit
  their items under the 128,000-character MCP output ceiling and report omitted
  trailing items with `truncated: true`. `lore_list` and `lore_search` instead give
  every field of a row a fixed JSON budget, so 25 maximal rows always fit: a title
  past 300 or a gloss past 500 characters of JSON is cut and marked `titleTruncated`
  or `glossTruncated`, as content and metadata are; detail and mutation responses
  return both whole. The SDK and MCP enforce the server's
  visible-ASCII Idempotency-Key rule client-side. Every vocabulary, bound, default,
  and pattern a client checks or sends before a request comes from `LORE_CONTRACT`, which
  `sdk:generate` reads out of the OpenAPI document by explicit path, from every
  endpoint the value guards (failing when one is missing or two disagree;
  `tools/sdk-codegen/contract.ts`, import-safe so `tests/packages/sdk-contract.test.ts`
  exercises both failures), and the
  SDK exports; the SDK, CLI, and MCP restate none of them (standard UUID syntax
  aside).
  JSON Schema cannot bound an object's serialized size, so the metadata bound is
  published as `x-lore-maxSerializedLength`; one Memory `limit` parameter cannot carry
  a list and a search default, so they are published as `x-lore-listDefault` (50) and
  `x-lore-searchDefault` (10), with no `default`.
  Clients in other languages use the HTTP API described by OpenAPI.
  Human-only TypeScript SDK Agent administration and Workspace portability methods
  do not imply new CLI commands or MCP tools;
- `src/modules/memories/schemas.ts` defines the OSS Memory wire contract with Zod 4;
  the scope and metadata schemas it shares with Proposals, Episodes, and Workspace
  archives live in `src/server/api/shared-schemas.ts` so no domain imports another
  for them.
  HTTP Memory writes validate with these schemas, and OpenAPI generates its
  Memory/create/update components from them. Browser wire types and public content
  limits are imported directly from the generated TypeScript SDK contract; browser
  modules must not import server/Core modules or run canonical chunk previews.
  Keep canonical content validation and chunking in server/Core code.
  Metadata is a JSON record whose refinement calls the engine's
  `validateMemoryMetadata` (serialized size plus storable text); do not restore a
  handwritten JSON walker or separate depth/node-count policies. The shared HTTP
  input boundary maps Zod/parser stack exhaustion to 400 for excessively nested JSON.
  The engine refuses NUL and unpaired surrogates in metadata, content, Observation
  text, and Link kinds before PostgreSQL would; HTTP still maps invalid-text
  SQLSTATEs to 400 as a backstop. Register
  recursive JSON with Zod when generating OpenAPI so references target `#/components/schemas`.
  The reusable engine owns the domain types and input rules; OSS owns
  authorization policy and the public wire mapping derived from them;

`src/server/api/app.ts` composes domain subrouters exported by `src/modules/*/routes.ts`
with Hono's `app.route()`. Keep route callbacks inline for parameter inference and
use `.get()`/`.post()`/etc.; Hono-owned responses use `c.json()`/`c.body()`.
Mount shared subrouters at both `/api` and `/api/v1`, and keep versioned-only
resources under `/api/v1`. Hosts inject lazy dependencies through
`src/server/api/dependencies.ts` and Hono context variables. Route modules own
Hono routing, parsing, authorization, and responses; domain services remain
framework-independent. Use `app.request()` for API tests, including middleware
and routing. Preserve the unversioned aliases and v1 contract, HEAD/OPTIONS/405
behavior, and shared admission policy in
`src/server/auth/auth.ts`. `admitRequest` verifies the human credential once and
passes the principal on. Workspace admission is then the prefix of the request's
first database transaction (`src/server/auth/actor-admission.ts`): a `PendingActor`
sends its statements ahead of that transaction's own, without a round trip of its
own, and they bind the RLS settings inside PostgreSQL from what they find. A human
is resolved, never registered (`lore.resolve_identity` plus `lore.is_active_member`;
Membership needs a registered User, so the prefix stays read-only and fits the
engine's read-only snapshots); an Agent is `lore.authenticate_agent_credential`,
which may record its use, so an Agent is admitted in a transaction of its own before
a read-only or repeatable-read one (the Graph, context packets) and before a search
that pays an embedding or planning provider, since its token is proved only in the
database. A refused Actor binds nothing: RLS shows the statements behind it nothing
and refuses their writes, and `actorTransaction` then answers
`WorkspaceAccessError` (403) whatever they returned. Every transaction of one
request shares its one admission: the first to run sends it, and a concurrent one
waits for its outcome and binds it before sending anything. Memory reads, search, Links, Graph, and
Memory-only context packets bind a pending Actor (`c.var.requestActor()`); other
routes call `c.var.resolveActor()`, one round trip of its own. `GET /workspaces`
registers a pending User (`PendingUser`, `lore.register_identity`) as the prefix of
its list. `tests/server/round-trip-budget.test.ts` pins every hot route's statements
and network waits, and each search configuration's (dense, planner, feedback,
context-group expansion, Memory-only context packets), for humans and Agents,
through the real `pg` adapter. `tests/server/function-grants.test.ts` pins the
full grant map, the grantees of every `lore` function (none is executable by
`PUBLIC`, and each sits with `lore_app`, `lore_maintenance`, both, or its owner alone),
so a migration that adds a function or changes a grant updates it on purpose; it also
proves a NOINHERIT request login holds nothing before its role switch. For unsafe methods `admitRequest`
returns 403 for a cross-site `Sec-Fetch-Site`, or an `Origin` matching none of the
URL host, `Host`, or first `X-Forwarded-Host`; `Sec-Fetch-Site: same-origin`
passes even behind a Host-rewriting proxy, and clients that send neither header
are unaffected. An `/api/` request with a well-formed `Bearer lore_agent_…` header
skips this check, because a browser never sends that header by itself. SQLSTATE 40P01/40001 map to a retryable 409
`transaction_conflict`. The public error vocabulary is `LORE_ERROR_CODES`
(`src/server/errors.ts`), which the OpenAPI Error `code` enum lists exactly. A
failure a caller may see extends `DomainError` there and declares its `code`;
domain modules name no HTTP status. The code-to-status table `HTTP_STATUS` lives
in `src/server/errors.ts`, which imports nothing, so the Edge admission path in
`src/server/auth/auth.ts` reads it without pulling the engine into middleware. A
route throws one too, `NotFoundError` for a
missing or invisible resource, and never writes `c.json({ code })` itself
(`error-response.test.ts` scans for it). `src/server/api/errors.ts` imports no domain
module: it answers each code with the table's status and names the engine's four
public failure classes, which cannot extend OSS classes. An engine
`LoreConfigurationError` (an out-of-range deployment option) is deliberately not
among them and answers 500. Clients must accept an Error `code` they do not know;
the OpenAPI schema says so. Domain handlers still authorize
Actors and install RLS. Every JSON request body goes through `jsonObject`
(`src/server/api/input.ts`), which counts UTF-8 bytes as the body streams and
returns 413 `payload_too_large`; a declared oversized `Content-Length` is refused
before any byte is read. The default bound is `MAX_JSON_BODY_BYTES` (10 MiB, the
cap Next's middleware body clone used to impose); Episodes and Evaluation Suites
pass bounds derived from their field limits (a Suite at 1,000 cases, 10,000-character
queries, and 100-id expected/forbidden lists must fit), and Workspace import passes
50,000,000 bytes. A body stream that fails mid-upload is a client abort and maps
to 400 `invalid_request`, never 500.
Workspace import refuses an Agent before it reads the body.
Next mounts Hono through its API catch-all via `hono/vercel`. Cloudflare uses
request-local Hyperdrive adapters and `waitUntil` queue notifications, before
OpenNext routing. Default dev/start/local-service commands remain single-service
Next.js on Bun with native hot reload; do not add an internal HTTP proxy, custom
outer server, or second API process to this profile.

Every Memory API response (create, read, update, list, search, context packets,
and Proposal acceptance) renders `createdAt`/`updatedAt` as RFC 3339 UTC with
microsecond precision through lore-core's `memorySelectColumns`; a `SELECT *`
row's driver `Date` drops microseconds, so host code returning Memories must
select through it, and any such `updatedAt` is an exact list cursor. Workspace
archive and Graph node timestamps stay millisecond and are not cursors.

### Workspace export and import

- Workspace export is always a human Actor/RLS-visible logical archive. Import must
  validate its checksum and limits, dry-run cleanly, require explicit owner remap,
  and record source provenance. It is not a PostgreSQL backup. Export is bounded
  to 48,000,000 serialized bytes (a running size sum with a sentinel row) so every
  archive fits the 50,000,000-byte import body limit. Import returns 413 before
  parsing (a declared Content-Length, or bytes counted while the body streams),
  validates archive metadata with `MemoryMetadataSchema`, writes in bounded
  set-based `jsonb_to_recordset` batches, enqueues embedding jobs in its
  transaction, and notifies maintenance after commit. A receipt replays only while
  every Memory it imported still exists; otherwise the same archive restores the
  missing Memories and reconnects them to the survivors. Archive validation, which
  dry-run also runs, refuses what PostgreSQL would reject at write time: NUL or
  unpaired surrogates in content, Link kinds, or any metadata key or string; a
  metadata `__proto__` key (Zod drops it while the checksum covers it); non-RFC
  3339 or out-of-range timestamps; and archives too deeply nested to checksum. All
  are 400 `invalid_archive`, never a SQLSTATE or 500. Export serializes the driver's
  `Date` timestamps with `toISOString()` (milliseconds); `exportedTimestamp` rewrites
  a text timestamp (as a type-parser override would return it) to RFC 3339 at full
  precision and validates it with import's rules, so export never emits a timestamp
  its own import refuses. Import stores the archive's timestamp text as provenance
  unchanged. The archive checksum (`src/modules/portability/checksum.ts`) is a
  permanent format that golden-value tests pin, one per archive format; it
  deliberately does not share request-replay hashing, which may change at any
  deploy. Change it only with a new archive format. Export writes
  `lore-workspace-v4`, which orders object keys by UTF-16 code unit, the same in
  every runtime, as `lore-workspace-v2` and `lore-workspace-v3` do, and gives every
  Memory a `title`, a `gloss`, and an `occurredAt`, null for none; import also accepts
  v3, v2, and `lore-workspace-v1`, whose checksum orders keys with the default-locale
  `localeCompare`, and verifies each archive in the format its manifest names
  (`WORKSPACE_ARCHIVE_FORMATS`, published as the manifest's `format` enum and
  `LORE_CONTRACT.vocabularies.workspaceArchiveFormats`). A v3 or v4 Memory must state
  its title and gloss and a v1 or v2 Memory must carry neither
  (`TITLED_WORKSPACE_ARCHIVE_FORMATS`); a v4 Memory must state its occurredAt and an
  earlier one must not carry it (`TIMED_WORKSPACE_ARCHIVE_FORMATS`): Zod would drop an
  unknown field while the checksum covers it, so an older importer would lose it
  silently. A release before schema revision 18 refuses a v4 archive, one before
  revision 15 also a v3 archive, and one before revision 9 also a v2 archive, so the
  target of a Workspace move must be upgraded first (docs/operations.md). The
  per-Memory size allowance (`ARCHIVE_MEMORY_OVERHEAD_BYTES`, 320) covers a v4
  record's ids, timestamps, occurredAt, version, and property names.

### Current gaps

Still incomplete: full Evaluation management UI, and Workspace member management.
`lore.create_workspace` makes its creator the only member, and although
`addMember` and the Membership RLS policies exist, no route, SDK method, CLI
command, or UI adds, re-roles, or suspends a member, so a second User can join a
Workspace only through direct SQL. Workspace-scoped Agent creation,
grant and credential lifecycle management, plus global rename/disable/delete
controls are available in the native `/agents` surface. Agent deletion requires a
disabled Agent, removes every grant and credential, and preserves Memories while
clearing their creating-Agent reference. Human-only Workspace
export/download, checksum-backed import dry-run, explicit owner remap, import
receipts, and deployment readiness/capabilities are available in `/operations`.

## Browser shell, cache, and import boundaries

- `src/shell/App.tsx` owns the native Memory workflow and client routing,
  `src/shell/Sidebar.tsx` owns the Lore shell, `src/shell/overview/` owns the
  Dashboard view (it composes several domains and owns no domain of its own, so it
  is not a `src/modules` entry), and
  `src/shared/browser/sdk.ts` configures the same-origin TypeScript SDK client,
  browser credentials, and `onRequest` request logging without a custom fetch wrapper.
  UI remains a distinct module within Next.js; it does not need a separate package
  or service. UI, CLI, and MCP depend on the TypeScript SDK, which calls the OSS API;
  the API supplies authorization and tenancy before composing Core and PostgreSQL.
  `bun run architecture:check` guards these dependency boundaries in CI: Biome's
  restricted imports plus `scripts/checks/check-import-boundaries.ts`, which keeps
  no baseline of tolerated violations. That script puts every file under `src/`
  and `packages/` in one layer (Core; SDK/CLI/MCP; server infrastructure; domain
  modules, split into server and `browser/`; server and UI composition; Next
  pages), lets a layer import only the layers below it (type-only imports
  included; server composition may import MCP, to serve it over HTTP), and holds cross-domain imports to its declared acyclic `MODULES`
  graph: a module imports another only when it declares that dependency, and only
  the files that module exports. Nothing the Cloudflare Worker bundle reaches may
  import a native or Bun-only package: the check walks from the wrangler `main`
  entry and from every file OpenNext compiles into it (`src/app/**`,
  `src/middleware.ts`, `src/instrumentation.ts`), and nothing the Edge middleware
  reaches may be engine (`packages/lore-core/`) or API-layer (`src/server/api/`) code.
  Imports come from Bun's TypeScript parser (`Bun.Transpiler.scanImports`), twice:
  once with inline `type` modifiers blanked, for what loads at run time (under
  `verbatimModuleSyntax` an all-inline-type clause still loads, as `import {} from`),
  and once with statement `type` modifiers blanked too, whose extra specifiers are
  the type-only imports; a comment beside a modifier reads as whitespace. Type-only
  imports count for the layer and module-graph rules, never for the Worker or Edge
  walks. No comment, string, regex, or JSX shape can hide one. A file that does not
  parse (reported at the parser's line:column), an unresolvable in-repo import, an
  import of an in-repo module that is not `.ts`/`.tsx` (stylesheets and other assets
  aside), and a declared `MODULES` dependency or export that nothing uses are all
  findings. The intended ways to load a module are a static import, `import()` of a
  string literal, and `require()` of a string literal the scan reports, and the guard
  refuses the loads no scan can resolve instead of missing their edges:
  `import("node:" + name)` and a literal Bun folds from parts (`"node:" + "fs"`) that
  its scan then never reports; every other reference to the global `require` (a
  computed argument, an alias, `(0, require)`, `require.call`, an optional call,
  `typeof`); calls of a locally bound `require` and of `module.require`;
  `import.meta.require` and `process.getBuiltinModule` written as those member
  chains; `import.meta` used as anything but a read of a known property (`url`,
  `dirname`, `filename`, `env`, `main`, `resolve`, ...), so it cannot be aliased,
  destructured, or indexed to reach its loader; and any value import of
  `node:module`, whose `createRequire` loads by any name (refused from the import
  records). Bun's transpiler `define` finds the global references, so a string cannot
  fake one; the rest are found by es-module-lexer over the JavaScript Bun emits,
  which has no types or comments, emitted without dead-code elimination so no
  `NODE_ENV` branch can hide a load. It is not a complete sandbox: it does not see
  `process.getBuiltinModule` reached through an alias, destructuring, an index,
  `process?.`, or `node:process`; other uses of `module`; `new Function` or `eval`
  source; the `Bun` global (`Bun.spawn`); or the target of
  `new Worker(new URL(...))`, which Turbopack does follow. A test pins each of these
  limits, so a change that closes one updates this list. Every browser-side file of a domain lives
  under `src/modules/*/browser/`, and that directory — not a list of blessed file
  names — is how both guards recognize browser code. Adding a browser file must
  never require editing `biome.json`; exposing a file to another module is a
  deliberate edit to that module's `exports`.
  `browser/data.ts` owns a domain's SDK calls together with its SWR hooks; API
  paths, Workspace headers, serialization, parsing, cancellation, and errors
  belong to the SDK. Do not reintroduce a per-domain `client.ts` layer that only
  forwards to the SDK. Components must not call `fetch`
  directly or recreate a shared browser HTTP transport. Development Graph benchmark
  requests are the isolated exception: `src/modules/graph/browser/prototype.ts`
  directly reads text to measure the original decoded UTF-8 payload, including
  whitespace. This endpoint is outside the public SDK/OpenAPI contract and returns
  404 in production. `GraphScalePrototype.tsx` owns
  prototype routing and the SVG control separately from `WorkerCanvasGraph.tsx`;
  the same file keeps benchmark remote state in SWR under its own cache key,
  with focus/reconnect refresh and error retries disabled during measurements;
  Sidebar's labelled Semantic search form reuses the Workspace-scoped hybrid search
  through the shared cancelable debounce hook (`src/shared/browser/use-debounced-callback.ts`);
  App drops the pending query via `searchCancelRef` on every query-context reset
  (Workspace, tab, type drill, route navigation, opening a Memory). Behavioral
  contract (normative copy in docs/DESIGN.md): typing debounces, explicit submission is
  immediate and closes the mobile drawer, an Enter consumed by IME composition
  never submits, and a deliberate Enter always searches;
- `src/shared/browser/cache-keys.ts` owns Workspace-scoped SWR keys; domain
  `src/modules/*/browser/data.ts` own hooks for Workspaces,
  paged Memories, search, Memory detail, graph reads, and mutations. Keep server
  data in this cache instead of restoring component-level `loaded`, request-id, or
  revision state. Memory writes patch the paged/detail cache and revalidate the
  paged list plus every cached search and the graph key, all through one path,
  `applyMemoryChange` (`src/shell/memory-cache.ts`); a domain view reports a write
  to the shell instead of touching another domain's cache keys. The paused browse
  list applies a save or forget as an exact patch; a write of unknown extent (an
  import, a failed review) makes its next resume re-read every page. A patch
  re-slices the cached pages, so whether the window is capped or complete is
  judged by the last page as the server returned it (`browseWindowState`). The Graph
  read model behind wikilinks and Related (`buildGraphStore`) lives in
  `src/modules/graph/browser/store.ts`, and browser bounds (Graph nodes, browse page
  size and window) come from the SDK's `LORE_CONTRACT`. Returning to browse re-reads only
  page 0, plus any later page that is missing from the cache, no longer matches the
  list, or sits behind a page 0 that gained or lost a Memory; every page is re-read
  on resume once the last full read is 5 minutes old
  (`MEMORY_RESUME_FULL_REFRESH_MS`). Only a refresh in which every page was read
  resets that age (`fullReadAfterResume`): SWR resolves `mutate()` with cached pages
  even when a page failed, so a failed or navigation-cancelled page must keep the
  previous record. Unknown read state renders through
  `src/shared/browser/read-state.ts`: "—" before data, "N+" for an incomplete or
  capped window, never 0 or "not found". Browser storage goes through
  `src/shared/browser/local-preference.ts`, which treats blocked storage as no
  preference. Browse eagerly fills at most 5,000 Memories (50 × 100-row pages),
  aligned with the Graph read budget; ranked search is the access path beyond
  that browse window;
- `src/app/[...path]/page.tsx` serves the same shell for `/graph`,
  `/memories`, and Memory detail deep links so browser refresh never loses the
  client route;

### Historical UI

Historical UI ideas may be reintroduced only when they serve the native product:

- the visual design, shell, memory browse/search UI, and Markdown rendering;
- security-header and Cloudflare Access JWT-verification techniques;
- pure utilities and tests whose behavior remains part of the new product.

The restored Dashboard/Graph/Memories interface consumes native `Workspace`,
`Memory`, `MemorySearchResult`, and `MemoryGraph` types directly. Do not add a
tool-shaped compatibility client, page/slug view model, `/api/call`, or any
generic upstream adapter to support the historical component structure.

## Memory Markdown rendering

- `src/modules/memories/browser/markdown.ts` parses a Memory body with markdown-it
  (CommonMark plus tables and strikethrough, `html: false`, no linkify, single line
  breaks kept, emphasis per `markdown-it-cjk-friendly` so `**注意：**请先阅读` is bold)
  and renders it with markdown-it's own renderer plus a few rules;
  `MemoryMarkdown.tsx` sets that HTML as the element's `innerHTML` and routes
  wikilink clicks. With `html: false` markdown-it escapes every character of the
  body; every rule that writes HTML escapes its text through `escapeHtml`, and
  `renderMemoryMarkdown` shows every hidden control in the result as its marker. Tests
  assert on the rendered HTML string, a pure function. react-markdown was rejected
  for its render cost (a 32,000-character body of nested quotes overflowed its stack,
  and a 6 KB table took 1.5 s), and rendering tokens as React elements ourselves was
  tried and dropped for its size. Titles, Graph labels, and search snippets are reduced
  to plain text by the same parser and rules (`plainInline`, `plain`),
  so the renderer loads with the shell.
  - `allowedHref` allows only http(s) links with a host and no userinfo or percent
    escape in it, and mailto; `normalizeLink` refuses a host written outside ASCII,
    and a mailto link written with anything outside ASCII or a percent escape
    anywhere, since a mailto URL names addresses past a `/` and in `?to=`/`?cc=` too
    and a mail client decodes its escapes. It reads the URL trimmed, as
    markdown-it's own parse does, so leading Unicode whitespace cannot hide the
    host, and it refuses a link whose scheme and authority markdown-it would not
    pass through unchanged (markdown-it keeps 63 characters of a longer host label
    and moves the rest after the port, which changes the port, and drops a host past
    255 characters). Each can make the shown URL name a host the link does not go
    to, so such a link stays text. The comparison decodes the percent escapes
    markdown-it adds to a mail address (`a|b@…` still links). An autolink shows its
    URL as written (`normalizeLinkText` is the identity), since markdown-it would
    show punycode hosts and percent escapes decoded. Images render as links, so a
    body never loads a remote URL; inside a link an image is its words, and an
    autolink in a link label renders as text, so anchors never nest. A link with no
    words of its own (none, or only spaces, zero-width characters, and characters
    that draw as nothing, such as variation selectors, Hangul fillers, blank
    braille, and the object replacement character) shows its target. A label of only
    characters that join the grapheme before it (a combining mark, a skin-tone
    modifier, a ZWJ continuation) still draws a link no one can see or click, a
    known limit (2026-09-29) that the follow-up showing each labeled link's real
    host removes.
  - An inline rule turns `[[reference]]` and `[[reference|label]]` into `wikilink` tokens before links or emphasis can claim the brackets, never in code. They resolve only when the reference names one visible graph node (the rule reads the map's own properties only); a resolved one routes in the client unless the click carries a modifier (`keepsBrowserClick`), and an unresolved one names its reference on hover; a label that shows nothing reads as its reference. The body parses once per content; a Graph refresh only renders it again.
  - Reference definitions are disabled so they stay text, an ordered item shows the
    number written for it (`value`, as a number, so `007.` reads 7; the browser
    would otherwise count on from the first; a number of five or more digits can
    outgrow the 1.3em indent on a phone, accepted 2026-09-29), and a fence's info
    string shows above its code. Bidirectional embedding/override/isolate controls,
    the left-to-right, right-to-left, and Arabic letter marks (U+200E, U+200F,
    U+061C; an RLM before digits draws `100 250` as `250 100`, so right-to-left text
    shows its marks too, decided 2026-09-29), and Unicode tag characters show as
    markers such as `⟨U+202E⟩` (`revealHidden`, `markdown.ts`, re-exported by
    `presentation.ts`): in the body, titles, Graph labels, and snippets, raw or as
    entities, and in Show source, the Memory's title (`memoryConfiguredTitle`), type
    and source labels (`metadataLabel`, at most 96 characters; the values stay as
    written as chip, filter, and legend keys), and the Proposal review screen's
    content, metadata, and Observation text, which show text as written. Code
    Evidence paths and symbol keys there and in Memory detail are not yet marked (a
    Code follow-up). Only the England, Scotland, and Wales flags keep their tag
    characters. A visible right-to-left character (U+05F3, U+061B, U+06D4) before
    digits reorders them just as a mark does, and a run of variation selectors shows
    as nothing; neither is marked (accepted 2026-09-29 as a known limit, since
    listing characters never closes the class; the follow-up renders digit runs as
    left-to-right isolates on every surface). Memory detail's "Show source" button
    shows the text and then every metadata key as written (`metadataSource`, one
    top-level key to a line with compact JSON values, so a value nested thousands
    deep never grows past its own length, and a value too deep for the browser's
    stack reads `⟨nests too deeply to show⟩` while every other key still shows; the
    Proposal review screen shows proposed metadata the same way), hidden controls as
    markers, so nothing the renderer turns into markup is ever out of a reader's
    reach.
  - A body whose blocks or inline markup nest past `MAXIMUM_MARKDOWN_NESTING` renders as text (`parseMemoryMarkdown`), because markdown-it drops the blocks past it and never bounds emphasis. A hostile 32,000-character body nested just under the bound (98 images inside each other) parses in about 250 ms, once per content; that was accepted (2026-09-29) rather than another rule. The tables of one body share `MAXIMUM_TABLE_CELLS` while parsing (the bounded `table` rule), because markdown-it fills in the cells a short row leaves out; a table is parsed no further than one row past what is left, and the table that goes past it and every later table stay paragraph text.
  - `MemoryView.tsx` wraps `MemoryMarkdown` in `PlainTextFallback`, so a body whose rendering throws shows as text.
  - `plainInline` (titles and Graph labels) renders a line with the body's parser
    and rules and keeps the words it shows; a line that may be a heading parses as a
    block, so a one-line heading reads as its text. `plain` (search snippets) does
    the same for at most 2,000 characters of a body and shows 200, code included,
    because search evidence is one chunk that may start inside a fence, and an
    ordered item's number as the body shows it. So a title drops exactly the markup
    the body renders: `2**10` keeps its asterisks, an entity reads as its character,
    a strike keeps its `~~`, and a link or image with no words reads as its target.
    A text whose words show nothing (`hasVisibleText`) keeps its text as written, or
    reads "Untitled memory" as a first line. A row title reads at most 300
    characters of its source, ends in "…" when cut, and is cut at 96 characters (a
    link or emphasis that crosses character 300 shows as written, accepted
    2026-09-29); titles and type/source labels are cached by what they read, Graph
    labels per source string, and snippets per search result, because each costs a
    parse; `textCache` drops the oldest entry past two browse windows and keeps
    copies, since in V8 a slice of a Memory's text would keep the whole text alive.
    Graph labels reduce text the server has already cut to its first sentence and 72
    or 96 characters, so a span that crosses that cut shows as written. A Graph read
    of 5,000 labels written as dense markup (`![![…`) costs about 0.6 s the first
    time a page reads them, where ordinary labels cost 10–18 ms; that was accepted
    (2026-09-29) rather than a second parser. A Memory's `title` reads its words as
    a line of the body would (`plainInline`), so a title written with Markdown, as
    agents often write them, shows the same words wherever it appears; it is at most
    256 characters on one line, so only a first-line title can reach the 300-character
    cut. Memory detail shows the title whole (`memoryDetailTitle`, memoized per
    Memory) and lists it, the English gloss, the type, and the source as written
    under Properties. Browse and search rows show the gloss as written, one muted line
    under the title (`search-row-gloss`, cut by CSS); search highlights query words in
    it. The UI reads only `title`; `metadata.title` is ordinary metadata
    since revision 16. The editor sends a title and gloss trimmed, or null to remove
    one, and asks for a gloss when the content is not in English.
  - `memoryBody` (`presentation.ts`) drops a first line the title shows only when it is a heading, or a line that opens with a bold or 【…】 run, with no other markup and no longer than the title shows it; a bold or 【…】 line must also be followed by a line that opens a block of its own, while a heading always ends at its line. Otherwise the title repeats rather than risk losing text. Its patterns are linear, which `presentation.test.ts` measures on hostile input.

## Graph and Memory Links

- `packages/lore-core/src/graph.ts` reads through the host-bound store, returning
  durable Memory Links and deriving
  affinity only among otherwise isolated visible Memories; `/api/graph` exposes
  that native read model without a gbrain dependency. Graph nodes expose an
  Actor-visible Memory Reference (`metadata.reference`, imported legacy slug, or
  the Memory UUID) for native wikilink navigation;
- Memory Links are written after creation through `PUT`/`DELETE
  /api/v1/memories/{memoryId}/links/{targetMemoryId}` (versioned-only, the
  `memoryLinks` subrouter in `src/modules/graph/routes.ts`), addressed by the
  natural key (source, target, `?kind=`, default `related`, never trimmed), so they
  take no Idempotency-Key or If-Match. Core `connect` is an upsert returning
  `{ link, created }` (PUT 201/200; a PUT replaces the whole Link, and an unchanged
  repeat writes nothing and emits no event) and `disconnect` deletes by the key
  (DELETE 204, or 404 when this Actor has no such Link to delete: none exists, its
  source is not writable, or its target is not visible). Both lock the source `FOR
  NO KEY UPDATE`, which under RLS admits only a writable source, and read the target
  through RLS; a missing, invisible, or unwritable endpoint answers one identical
  404. A target that vanishes mid-write is the same 404: `connect` returns null when
  RLS filters a replacement, and OSS maps an insert's 42501/23503 to null.
  A Link whose target later turns private stays stored but invisible, and its author
  can neither rewrite nor delete it until the target is visible again. `connect`
  refuses to create a Link past a `MEMORY_LINK_LIMITS` bound, with
  `MemoryLinkCapacityError` (409 `memory_link_capacity_exceeded`): 16 kinds from one
  Memory to another (directed; the reverse is its own pair), 1,000 Links from one
  source, and, counting only Links from the writer's own Memories (the Actor's
  User's, `storage.ownerId`), 1,000 to one target and 50,000 in the Workspace
  (`maximumLinksPerOwner`, held equal to `MAX_WORKSPACE_ARCHIVE_LINKS` by a test).
  Per-owner counting (the user's 2026-09-28 decision) means no member's Links spend
  another's quota and the total count reads only the writer's own Links; the cost is
  that a Workspace, or one target, may hold one quota per owner. One owner's Links
  alone always fit one archive, but several owners' visible Links together can
  exceed it, and export then fails closed with `WorkspaceExportLimitError`, as it
  already does past 10,000 visible Memories. Replacing an existing Link never counts.
  Each count stops at its bound and sees only the Links the writer's RLS shows, so
  these bound each write rather than every stored row: a Link hidden by a target
  turned private is not counted, because counting it would reveal the target. The
  source and pair counts are exact among connects, which serialize on the source
  lock; the target and owner counts may overshoot by concurrent writes from the same
  owner's other sources. Workspace import's batch insert is bounded by the archive
  limits instead. Link metadata is limited to 1,000 `JSON.stringify` characters
  (`maximumMetadataSerializedLength`) by `validateMemoryLink`, so direct writes and
  Workspace import (400 `invalid_archive`) share it; OpenAPI publishes it as
  `x-lore-maxSerializedLength` on every Link metadata schema through
  `linkMetadataSchema` (`src/server/openapi/shared.ts`). Links stored before this
  bound, by an earlier import, keep their metadata. `scripts/checks/smoke-memory-core.ts` holds the source row from another
  session so two PUTs of one new key reach their writes together, and requires one
  201 and one 200 for the same Link; it counts only sessions whose `pg_blocking_pids` chain leads
  back to that holder (a second waiter queues behind the first one's tuple lock),
  read from `pg_locks` (a `pg_stat_activity` poll inside the holder's open
  transaction would see one frozen snapshot). The engine relies on READ COMMITTED:
  each statement's fresh snapshot is what lets a writer queued on the source lock
  see the Link its predecessor committed. A new Link's insert is `ON CONFLICT DO
  NOTHING`; when it finds the key taken by a Link the first read could not see (a
  target briefly invisible, or a batch insert since), the whole connect runs once more
  under a fresh lock, replacing that Link if it is visible now or inserting again if a
  disconnect removed it in between, so neither race answers 500 or a false 404. The route
  refuses any query parameter but one `kind`, so a misspelled parameter cannot make a
  DELETE fall back to the default kind; the SDK refuses a kind with an unpaired
  surrogate, which URL encoding would turn into U+FFFD.
  `GET /api/v1/memories/{memoryId}/links` (core `list`) returns one page of a visible
  Memory's Links with their metadata, `direction=outbound` (default) or `inbound`,
  newest first by `(createdAt, id)`, 1 to 100 per page (default 50), continued by
  `x-lore-next-cursor`, whose shared cursor carries the last Link's `createdAt` in its
  `updatedAt` field. RLS lists a Link only when both endpoints are visible; a missing
  or invisible Memory is 404. The SDK
  (`linkMemories`/`unlinkMemories`/`listMemoryLinks`), CLI (`memory link`/`memory
  unlink`/`memory links`), and MCP (`lore_link` and `lore_unlink`, both destructive
  because a link replaces an existing Link's fields, and separate so a host can gate
  deletion on its own; read-only `lore_links`, at most 50 Links per call, each
  Link's metadata bounded to 1,000 characters with `metadataTruncated`) take the
  kind, weight, metadata, and list bounds, the directions, and the default kind and
  weight from `LORE_CONTRACT`;
- `src/modules/graph/browser/WorkerCanvasGraph.tsx` and its colocated Worker own the production
  Graph renderer: D3 simulation runs off the main thread, links and nodes paint on
  one Canvas, cold layout reveals progressively, and interaction frames transfer
  coordinate deltas. Preserve viewport culling, the 40,000-link paint cap, label
  collision, elastic drag, user zoom/pan across hide/show and resize, and fit behavior.
  Labels are intentionally interaction-driven (hover, selection, or filtering),
  while centrality is expressed through node size and physics rather than persistent
  degree annotations. `src/modules/graph/browser/rendering/graph.ts` retains the shared Graph instance contract,
  label helpers, and the legacy SVG benchmark control;

The native Graph endpoint caps reads at 5,000 visible Memories
(`MEMORY_GRAPH_LIMITS.maximumNodes`); a `limit` that is not an integer from 1 to
that bound is a 400, not a silent clamp or fallback. It returns at most 40,000
(`MEMORY_GRAPH_LIMITS.maximumLinks`) of the RLS-visible Memory Links whose endpoints
are in that node set, in creation order, and reads only their endpoints, kind, and
weight, never metadata. When more exist, a cut takes each source owner's newest
Link in turn (`row_number()` per owner, then across owners), so each owner keeps
at least an equal share and one member's Links cannot crowd another's out of every
member's Graph; within one owner the newest survive, so a Link just written stays
visible. Owners are ranked only inside the query and never reach the response. The
bound limits the response, not the sort, which still ranks every candidate Link. A cut sets
`linksTruncated` and suppresses affinity, because isolation is then unknown. The
browser keeps `isGraphCapped` for the node budget (wikilink and in-graph wording) and
uses `areGraphLinksPartial` for Link-derived counts, which a cut makes lower bounds;
Memory detail says the Link budget was reached instead of blaming the node window.
Otherwise it derives at
most three affinities per Memory among the first 500 otherwise isolated nodes. Every
Graph link carries `derived` (true only for affinity), so a durable Link whose kind is
the string `affinity` is never mistaken for a derived edge. Each
node reads only a 1,000-code-point content prefix; complete content is fetched
only for the ≤500 isolated affinity candidates and for a node whose prefix cannot
decide its preview or label, and a version mismatch between those statements
rereads the graph in full. The
Worker + Canvas renderer is measured against the migrated ~1,000-node / ~2,200-link
graph. Preserve D3 as the layout engine without moving the simulation or links back
onto the main-thread SVG DOM. The `/prototype/graph-scale` benchmark shell reuses
the production renderer and compares it with static Canvas and legacy SVG controls.
It uses one compact radial layout and one adaptive interaction model at every scale:
at most 900 active nodes plus
pinned real boundary endpoints. Its Worker frames contain active coordinate deltas,
while Canvas culls the viewport and caps rendered links at 40,000. Do not describe
the interactive field as exact far-field physics; the initial Worker layout still
uses the complete D3 graph and remains the stress bottleneck. Cold layout starts
from a deterministic, collision-spaced low-discrepancy disk and runs at most 48
force ticks with accelerated alpha decay. Pre-layout coordinates stay hidden while
nodes that remain visually still across consecutive Worker ticks are progressively
revealed; the centered status card visualizes progress without a numeric counter,
and only relationships whose endpoints are both visible may appear. Newly revealed
nodes grow from zero to their final radius with a short non-bouncy Canvas transition;
the first meaningful revealed batch receives a visible-bounds camera fit, and
completion preserves the same Canvas while easing into the final fit. Reduced-motion
actors receive the final radius and camera fit immediately. Layout-time pointer input
stays blocked so drag messages cannot queue behind the synchronous cold simulation.

## Embedding maintenance

- `packages/lore-core/src/maintenance.ts` owns leased, idempotent document embedding and
  deployment-wide re-index discovery. A provider/model/revision change builds
  generation-scoped vectors beside the active generation without rewriting
  canonical chunks. Activation requires exact coverage and atomically moves the
  prior active generation to bounded rollback. Postgres is the durable job source;
  rollout maintenance drains both the serving and explicitly configured building
  provider/model generations, because request writes continue to enqueue serving
  jobs until cutover. The self-host Bun worker runs the sweep, Code Index jobs, and
  embedding jobs as independent loops, draining both generations sequentially
  within the embedding loop, while Cloudflare Queues are wake-up hints for both
  with a scheduled two-generation database sweep as the delivery backstop.
  A claim returns only the job Memory's chunks that still lack a vector in the
  job's generation, so a re-armed job embeds only what is missing, and a job with
  nothing missing completes without a provider call.
  Both hosts drive one runner, `createEmbeddingMaintenance(database,
  { embeddingProviders, generationRetentionSeconds, logger })`, with one lane per
  provider, serving first: `run(message?)` claims the job a `{ jobId }` queue
  message names (trying each lane) or, with no message, any due job, rotating the
  starting lane so a rollout cannot starve serving, and answers `invalid` for a
  malformed message; `sweep()` prunes expired retiring generations (default 7-day,
  minimum 1-hour retention), seeds at most 1,000 stale jobs per generation, and
  reports each lane; `pending(limit)` returns `{ jobId }` messages for the
  Cloudflare fan-out. A lane's lease comes from `EmbeddingProvider.requestTimeoutMs`:
  the Google, OpenAI, and AI Gateway adapters publish their SDK timeout (from
  `LORE_EMBEDDING_TIMEOUT_MS`, clamped to 1–600 s), and Ollama, whose SDK has no
  deadline, publishes none and gets the default 420-second window. Log entries
  carry the generation's provider/model/revision. The lanes, the lease rule, and
  the round-robin coordinator are internal to the engine; hosts keep environment
  parsing, concurrency, loops, queue transport, and log format.
  `createEmbeddingGenerationAdmin(database)` (`findReport`, `activate`,
  `requeueDeadJobs`) backs the `db:embedding:*` commands, and readiness asks
  `embeddingGenerationServing(transaction, identity)`. The embedding-dimensions
  check lives in `createMemoryMutationPrimitives`, so every host module that writes
  Memories refuses a provider of another width.
  Embedding and Code Index maintenance return `lost`, a normal outcome, when
  another run took the lease or the Memory was deleted mid-embed; `--once` runs
  one cycle for CI. Hosts never see embedding job ids: the engine registers the
  queue notification of every job row it inserted (`RETURNING true` needs no
  SELECT grant), including a metadata-only update whose prior embedding is still
  pending, as one post-commit effect of that transaction, which sends at most
  1,000 messages (the sweep finds the rest) and nothing after a rollback. `bun run db:embedding:requeue-dead` re-arms one generation's dead
  embedding jobs after an outage (dry-run count unless `--apply`).
  `db:embedding:report` and `db:embedding:activate` require
  `LORE_EMBEDDING_BUILD_PROVIDER`/`MODEL` or `LORE_EMBEDDING_PROVIDER`/`MODEL`
  explicitly (they run with `--no-env-file` and never fall back to the default
  model), and print the provider/model/revision they acted on;

Chunking and lexical indexing
are synchronous; document embedding, retry, and deployment-wide re-indexing are
background maintenance. The Ollama, Google Gemini, OpenAI, and Vercel AI Gateway
adapters are configured once per deployment, and embedding failure is explicit (`NULL`) and
never blocks a Memory write. Local deployment defaults are Qwen3-Embedding 0.6B at
1024 dimensions with `OLLAMA_KEEP_ALIVE=0`.
The self-host worker defaults to one leased embedding job at a time; optional
`LORE_MAINTENANCE_CONCURRENCY` uses independent leases, is a hard per-round bound on
embedding leases, and must be sized with the database pool and provider capacity;
`LORE_MAINTENANCE_POOL_SIZE` defaults to concurrency + 2 for the sweep and Code
Index loops. Keep local Ollama at one unless measured.

## Memory Proposals and Episodes

- Memory Proposals are the safe boundary for suggested create/update operations:
  an Actor with write authority may submit complete proposed content and up to 50
  total visible Memory/Observation evidence ids and typed Code Artifact anchors,
  but only the owner human may accept or reject it. A Code anchor snapshots its
  exact commit/path/symbol/declaration/chunk-ordinal/declaration-context/content
  digests under submission-time RLS and acceptance copies
  it transactionally to Memory Code Evidence without re-resolution; it must survive
  rebuildable Artifact pruning. Acceptance copies the Proposal's surviving Observation
  evidence to Memory Observation Evidence in the same transaction, and fails with
  `memory_observation_evidence_capacity_exceeded` rather than pass the per-Memory bound.
  Pending proposals never enter Memory browse/search/Graph/export/outbox. Update
  acceptance is exact-version and never silently rebases; future opt-in AutoDream
  work must use this boundary instead of silently persisting generated content.
  Proposal content expires after 30 days, and hard-deleting a target or accepted
  Memory removes its associated proposals and replay bodies immediately.
  A Proposal stores a title and a gloss as changes, not complete values:
  `changes_title`/`proposed_title` and `changes_gloss`/`proposed_gloss`. A create
  always states both (`proposedTitle`, `proposedGloss`, null for none); an update
  states one only when it sets (or, with null, removes) the target's, and the wire
  omits it otherwise. A Proposal stored before revision 15 has both flags false, so
  it keeps the target's. The review guard holds the accepted Memory to each proposed
  value for a create, and for an update that changes it.
  Accepting an update locks the target Memory before the Proposal, the same order
  as forget's BEFORE DELETE trigger; keep it. Submitting an update holds its target
  `FOR KEY SHARE` until commit, because the target has no foreign key to take that
  lock: a forget under way makes the submission wait and then find no target, and a
  later forget waits for it and then scrubs the Proposal and its replay body. Evidence
  forgotten after its visibility check is refused by its foreign key and answers the
  same 403 as invisible evidence (`scripts/checks/smoke-memory-core.ts` races a forget
  under way against both on PostgreSQL). The lock makes an update or acceptance of the
  target, which locks it `FOR UPDATE`, wait for the submission, and a submission that
  reclaimed an expired key naming the same target can deadlock with a forget of it
  (a retryable 409); moving updates to `FOR NO KEY UPDATE` is a follow-up;
- Episodes are bounded, ordered evidence envelopes; their immutable Observations
  preserve message, tool, document-fragment, or event content until the owner User
  or an authorized Agent explicitly forgets the Episode. They default private, never enter ordinary
  Memory retrieval or Graph, and may be read as Proposal evidence only through
  current Actor/RLS visibility. An Agent records provenance; it is not a generic
  Source. `src/modules/episodes/service.ts` owns authorized recording through
  `lore.record_episode` and request replay; Core owns normalized Episode validation,
  storage reads/deletion, and the separate, rebuildable hybrid
  retrieval index. Recording an Episode builds no index (the user's 2026-10-14
  decision: the lexical index takes about 8× the stored raw text, and following a
  Memory to its source needs none). The owner, or an Agent acting for the owner,
  builds one Episode's exact lexical chunks on request with `POST
  /api/v1/episodes/{id}/index`, SDK `indexEpisodeEvidence`, CLI `episode index`, or
  MCP `lore_index_evidence`; it is idempotent, calls no provider, and searches never
  backfill as a side effect. The chunks are the `partitionMemoryContent` parts of
  each Observation, but a whitespace-only part is not stored (the chunk table
  refuses it), so raw whitespace never blocks indexing and the Observation stays as
  written; neighbor expansion stops at such a part, so every excerpt is one exact
  span. Public
  `POST /api/v1/episodes/search`, SDK `searchEpisodeEvidence`, CLI `episode search`,
  and read-only MCP `lore_search_evidence` search raw evidence separately from
  canonical Memory. This first public path is lexical (simple/English FTS plus
  bounded CJK substring grams), not semantic QA or automatic conflict resolution.
  Metadata and Episode scope filter every channel before top-k. Since revision 22
  the channels (simple and English FTS, CJK grams, and the semantic channel) run in
  the host's `lore.episode_evidence_candidates`, built and guarded like
  `lore.lexical_candidates`, and the engine reads every candidate back under RLS.
  It must answer exactly what `referenceEpisodeEvidenceCandidates` (the
  pre-revision-22 statement) answers; `tests/server/episode-evidence-candidates.test.ts`
  compares them for Users, Agents, revoked access, filters, and ties, and pins the
  grant, failing closed, the read-back, exactness with the HNSW index priced in, and
  that each probe uses 0023's Workspace-leading GIN as the owner. The CJK probe tests
  `lore.extract_cjk_grams(normalize(content, NFC)) && grams`, the index expression;
  the count it ranks by stays `strpos(normalize(content, NFC), gram) > 0`. Excerpts carry
  Episode/Observation ids, source `observedAt`, and index revision and inclusive exact chunk ordinals;
  chronology is evidence, not an authority rule. The existing optional dense/planning/reranking Core seam remains
  available to evaluation, without adding a background Episode embedding job.
  In the index: exact Observation partitions and generation-scoped vectors stay
  under Episode RLS, may be source-scoped before top-k, and never become canonical
  Memory. A Memory may cite the Observations it came from (Memory Observation
  Evidence, `src/modules/episodes/observation-evidence.ts`, migration 0014), so an
  agent can read the original text when a Memory lacks a detail; the agent decides
  when, never Lore (`docs/research/memory-source-expansion.md`). `PUT`/`DELETE
  /api/v1/memories/{id}/observation-evidence/{observationId}` cite and remove by
  natural key with no Idempotency-Key (201/200 and 204; one 404 for an unwritable
  Memory or invisible Observation), at most 50 citations the Actor can see per Memory
  (409 `memory_observation_evidence_capacity_exceeded`); `GET
  .../observation-evidence` lists them; `POST /api/v1/memories/observation-evidence/read`
  returns the cited Observations of 1 to 20 Memories in the given order, each Memory's
  oldest observed first, each Observation once, whole until a code-point budget
  (default 24,000, at most 100,000), the first one past it cut and the rest listed as
  omitted, reading lengths first so no more text leaves the database than fits. SDK
  `citeMemoryObservationEvidence`, `removeMemoryObservationEvidence`,
  `listMemoryObservationEvidence`, and `readMemorySources`; CLI `memory
  cite|uncite|evidence|sources`; MCP `lore_cite_evidence`, destructive
  `lore_uncite_evidence`, and read-only `lore_read_evidence`, which `lore_search`
  points agents to. Workspace export carries no Episodes, so it carries no citations
  either. Any future automatic retention must be an explicit opt-in deployment policy;

## Providers, search, reranking, and retrieval knobs

- native Ollama query planning uses `/api/chat` with thinking disabled,
  deterministic decoding, a 4K default context, and a 256-token output cap; match
  `LORE_QUERY_PLANNER_NUM_CTX` to any benchmark reader sharing the same model server
  so Ollama does not reload between calls. Do not route local Qwen planners through
  the less controllable OpenAI-compatible surface;
- Vercel AI Gateway is one deployment credential (`AI_GATEWAY_API_KEY`) over two
  different contracts, and Lore's adapters follow that split rather than assuming
  one surface. Embedding, query planning, and the benchmark reader/judge use its
  OpenAI-compatible surface (`https://ai-gateway.vercel.sh/v1`), shared with the
  native OpenAI adapters in
  `src/server/providers/embedding/openai-compatible.ts`; the planner states
  structured output as `json_schema` there because that surface does not document
  OpenAI's `json_object` mode. Reranking is **not** on that surface: the gateway
  serves it as the Cohere Rerank contract (`POST /v2/rerank`), so
  `src/server/providers/reranking/hosted.ts` reaches it with the same Cohere
  client at the bare host, and warns that the dialect has no instruction field.
  Every gateway model is a `creator/model` slug, which the adapters require. A
  vector's provider is part of its embedding-space identity, so reaching one model
  through the gateway is a different generation from calling that provider
  natively — moving between them is a deployment-wide re-index;
- `packages/lore-core/src/capabilities.ts` defines the embedding, reranking, and
  query-planning capability contracts in one file;
  `src/server/providers/reranking/vllm.ts` implements strict vLLM and llama.cpp `/v1/rerank`
  plus vLLM-Metal `/score`, while `src/server/providers/reranking/hosted.ts` has concrete Cohere
  v2, Memos MemReranker, and Voyage v1 adapters. Search fuses exact simple/English
  FTS, a two-term relaxed
  English recall channel with query-side proper-name/identifier specificity
  weighting, a deterministic CJK substring channel
  (`deterministic-cjk-substring-rrf-v1`), and dense candidates before reranking
  only authorized evidence passages. Do not replace those bounded query heuristics
  with per-request corpus frequency scans; under RLS the measured scan doubled
  hybrid latency. The CJK channel exists because Postgres `simple`/`english` FTS
  cannot segment CJK — an entire punctuation-bounded run indexes as one token — so
  query-side Han/Hiragana/Katakana/Hangul runs become at most 24 three-code-point
  grams (a two-code-point run is its own gram), requiring two matched grams whenever
  the query yields two or more. Under RLS no lexical channel can use an index:
  `enable_seqscan=off` under `SET ROLE lore_app` proved the policy keeps non-leakproof
  operators (`@@`, `@>`, `LIKE`) out of index conditions, which is why 0002 and 0003
  dropped the chunk GINs and every channel was a Workspace scan. Since revision 12 the
  channels run in the host's `lore.lexical_candidates` (`db/migrations/0012`), a
  SECURITY DEFINER function that applies the `memories_select` predicate itself and
  answers ids and ranks only, so 0013's Workspace-leading GINs serve it; the CJK
  channel tests `lore.extract_cjk_grams(content) @> ARRAY[gram]`, which holds exactly
  when `content LIKE '%gram%'` did. The engine reads every candidate back under RLS
  before fusing, so an over-answering function cannot reveal a row. The function must
  answer exactly what the reference channels in `@corespeed/lore-core/testing`
  (`referenceLexicalCandidates`, the pre-revision-12 statement) answer through the
  same policy: the engine contract suite and `tests/server/lexical-candidates.test.ts`
  compare them for Users, Agents, revoked access, filters, and limits, and the latter
  pins the grant, failing closed, the read-back, the CJK index terms over every code
  point, and that each probe uses its index as the owner and cannot under RLS. A
  change to a lexical channel changes the reference and the function together.
  Measured on PostgreSQL 18 with lexical-only search (2026-10-06): a 76k-chunk
  Workspace went from 10.9 s to 106 ms median (worst 11.9 s to 0.46 s, CJK 9.9 s to
  52 ms) and a 1,500-Memory one from 99 to 31 ms, with every result id, score, and
  evidence identical. Three things keep the common-word cases fast without changing
  any rank: the relaxed channel finds chunks matching two or more terms with one GIN
  probe (the OR of every pair of term queries) instead of reading every single-term
  match; the relaxed and entity alias channels score each match once and then read
  Memories in score order only until their top candidates are known; and the relaxed
  channel reads each chunk's tsvector into memory once (`|| ''::tsvector` under
  `OFFSET 0`), because about half of them are stored out of line and every column
  reference would fetch them again. What remains is scoring every chunk that matches
  two relaxed terms, which a query of words in a third of the Workspace makes about
  16k chunks (~0.4 s).
  Since revision 25 the relaxed channels use at most six terms
  (`RETRIEVAL_RELAXED_TERM_POLICY`). A query of six or fewer is unchanged. A longer
  one keeps the six present terms found in the fewest of the first 1,000 visible
  chunks of the searched Memories, in (memory_id, ordinal) order, then the heavier,
  then by text;
  only visible chunks are sampled, so another User's private Memory never decides
  which terms are kept. Six terms make at most 15 probe pairs; a 17-term question
  made 136, and its probe alone took 0.19 s. On 500 LongMemEval-S questions over
  48,000 real chunks, lexical search went from p50 70 ms and p95 466 ms (worst
  0.95 s) to p50 44 ms and p95 156 ms (worst 0.29 s); 278 questions had more than
  six terms. Terms that no visible chunk or name matches drop first, which changes no
  answer, so they never displace a term that can match. The full eval gate against
  revision 24 (2026-10-30, gemini-3.5-flash reader, gpt-5.6-luna judge) was
  `improved`: LoCoMo answers 56.1% to 56.8% and all-gold retrieval 68.8% to 69.6%
  (19 fixed, 6 broken, p = 0.015); LongMemEval-S answers 60.6% to 61.4% and
  retrieval 97.9% to 98.1% (within noise). `referenceLexicalCandidates` states the
  rule, and `tests/server/lexical-candidates.test.ts` pins that Bob's private notes
  make a term frequent for Bob only.
  Since revision 20 the semantic channel runs in the host's `lore.semantic_candidates`
  (`db/migrations/0020`), built and guarded like `lore.lexical_candidates`. Under RLS
  each embedded chunk passed the chunk and embedding policies, which look up its
  Memory again, one row at a time; the function checks visibility once for each
  Memory, computes each distance in the scan (a parallel worker can), and reads a
  chunk's ordinal only for the top candidates (`FETCH FIRST … WITH TIES` on distance
  and recency keeps every row the full order can place in the top). It stays exact:
  the distance is `(embedding <=> query) + 0`, which the planner cannot match to the
  HNSW index, so no ORDER BY becomes that approximate scan (it stops after
  `hnsw.ef_search` candidates, before the filters). It must answer exactly what
  `referenceSemanticCandidates` (the pre-revision-20 statement) answers; the engine
  contract suite and `tests/server/semantic-candidates.test.ts` compare them, the
  latter for Agents, revoked access, ties, and with sequential scans and sorts priced
  out, and pin the grant, failing closed, and the read-back. Measured on PostgreSQL 18
  with 55k visible 1024-dimension chunks (2026-10-25,
  `tools/evaluation/database/measure-search-latency.ts`): the channel went from about
  1.5 s to 0.3 s, and hybrid search with rare words from 1.56 s to 0.30 s.
  Since revision 24 a large Workspace's answer comes from the HNSW index
  (`db/migrations/0024`). The engine passes `RETRIEVAL_SEMANTIC_POLICY.exactScanLimit`
  (20,000). Below that many vectors of the generation, the function stays exact, as
  above. At or above it, the function walks the index in distance order
  (`hnsw.ef_search` 200, `hnsw.iterative_scan = relaxed_order`,
  `hnsw.max_scan_tuples` 40,000 on pgvector 0.8 or later), and only visible,
  filtered rows count toward the limit, so visibility still applies before top-k. A
  walk that fills fewer rows than the limit (a Workspace that is a small share of the
  index, or an older pgvector) falls back to the exact comparison; a short
  approximate answer is never returned. The distance threshold applies after the
  walk, and `WITH TIES` keeps equal distances for the exact tie order. Measured on 48k
  real chunks (LongMemEval-S sessions, all-minilm vectors padded to 1024, 100
  questions, 2026-10-29): recall against the exact answer was 98.7% at k 40 with no
  threshold, and 99.95% with the default threshold 0.5; the channel took 15.6 ms
  instead of 556 ms (k 200: 97.4% and 99.99%, 27 ms). At k 800 the planner chooses
  the exact plan itself (about 0.36 s). `tests/server/semantic-candidates.test.ts`
  runs the approximate path (`exactScanLimit: 0`) for Users and an Agent against the
  reference, and proves that the vectors were read through the HNSW index.
  Since revision 15 the function also runs four name channels over a Memory's title
  and English gloss, `lore.memory_name_text(title, gloss)` (`name_simple`,
  `name_english`, `name_relaxed_english`, `name_cjk`), the content channels' rules
  applied to that text, served by 0017's Workspace-leading GINs on the same
  expressions. Names belong to the whole Memory, so a name match answers the
  Memory's first chunk (ordinal 0), which the engine fuses like any other candidate;
  the reference channels in `@corespeed/lore-core/testing` carry them too, over
  `concat_ws(' ', title, gloss)`. A gloss is how an English query reaches a Memory in
  another language when the dense channel is off or misses it; keyword matching
  still needs the gloss to use the query's words (`rollback` is not `roll back`).
  Names are not embedded: the dense channel and the reranker passage read chunks
  only, and feeding them into either is an embedding-protocol or retrieval change
  that needs a new revision and a versioned evaluation. No external benchmark carries
  titles or glosses, so the name channels leave every recorded score unchanged.
  A search may also carry translations: the same question in other languages, at most
  `MEMORY_SEARCH_LIMITS.maximumTranslations` (3), each trimmed and bounded as the
  query is (`memorySearchTranslations`). The caller supplies them; Lore never
  translates. Memory search and Episode evidence search run each translation as one
  more query after the original and before planner rewrites, through every lexical
  and dense channel, and fuse all of them with the same RRF; the planner, feedback
  rounds, and the reranker read only the original query, and translations do not
  count against `queryPlannerMaxQueries`. A translation reaches every Memory, a Memory
  without a gloss included, and an agent writes one far more reliably than it
  summarizes content into a gloss, so MCP's search tools ask the agent to send one
  whenever the Workspace may hold another language; a gloss still serves a query
  that carries none, such as English typed into the UI. HTTP takes them as repeated
  `translation` parameters beside `q` (refused without `q`), as `translations` in an
  Episode evidence search body, and as `memoryTranslations` in a context packet;
- provider adapters and benchmark readers/judges prefer official OpenAI, Google Gen AI,
  Ollama, Cohere, and Voyage SDKs with their default transport. Use SDK-native timeout
  and retry configuration; do not wrap their fetch. Direct optional fetch injection
  is a test seam only. The accepted 2026-09-15 tradeoff is no Lore-enforced SDK response
  byte cap and no Ollama SDK non-streaming timeout (provider timeout settings apply to
  other providers). Maintenance leases do not cancel requests; a stalled native
  Ollama call may hold the worker until recovery. Follow
  [`docs/operations.md`](operations.md#stalled-ollama-maintenance) and do not
  describe a lease as a provider deadline. Ollama adapters reject the SDK cloud host to prevent implicit
  environment credential use. Keep application-level embedding/result/score validation. MemOS and
  vLLM/llama.cpp reranking retain exact-contract HTTP adapters through
  `src/server/providers/request.ts` with status handling and bounded reads.
  Every adapter validates its base URL through `providerBaseUrl`
  (`src/server/providers/environment.ts`): http(s) only, and HTTPS outside
  `127.0.0.1`, `localhost`, `[::1]`, or the Compose `host.docker.internal` bridge.
  Only a self-hosted surface that is sent no credential may opt out. The vLLM
  planner, benchmark reader, and benchmark judge never fall back to
  `OPENAI_API_KEY`; they send only their own explicit key, and any keyed
  benchmark reader/judge request requires HTTPS outside loopback.
  `tools/evaluation/shared/dataset-download.ts` owns streaming, checksum-verified
  downloads and atomic promotion. MemoryAgentBench's row-to-JSONL adapter lives in
  `memoryagentbench-download.ts`. Local service probes live in `scripts/dev/lib/health-check.ts`;
- Optional multi-query planning is the `QueryPlanningProvider` capability.
  OSS adapters in `src/server/providers/query-planning` see only the original question; search keeps
  that question, runs every generated query under the same Actor/RLS transaction,
  fuses only visible results, and then optionally reranks them;

Invalid embedding configuration and provider request failures must warn server-side
and degrade to lexical/`NULL` behavior; they must not block Memory reads or writes.
Lexical degradation quality is language-dependent: FTS carries English, while CJK
content is carried by the substring channel — before that channel existed, an
embedding outage left CJK Memories near-unsearchable while readiness still
reported merely degraded. Keep the versioned CJK suite categories green when
changing any lexical channel.
Optional reranking is configured once per deployment. The llama.cpp, vLLM,
vLLM-Metal score, Cohere, Memos, and Voyage adapters consume their concrete official
rerank contracts; the Memory module must finish RLS-filtered candidate
retrieval before calling it, pass evidence passages rather than unrestricted Memory
content, and fail open to deterministic fused order on any reranker failure. Managed
reranking exports those authorized passages to the configured provider and therefore
requires an explicit operator privacy/compliance decision; use HTTPS outside localhost. A
llama.cpp reranker uses its GGUF model's embedded template and must never claim that
`LORE_RERANK_INSTRUCTION` was sent to or honored by that server. A
calibrated `LORE_RERANK_MIN_SCORE` may abstain after successful reranking, while
`LORE_RERANK_DIVERSITY_LAMBDA` may apply MMR-style lexical evidence diversity; both
default to behavior-neutral values and must be justified by versioned evaluation.
Require exactly one finite `[0,1]` score for every authorized rerank candidate;
duplicate, missing, foreign, or unnormalized results must fail open to the
deterministic first-stage order rather than enter calibration or rank fusion.
Rank by those validated scores with a stable sort, never by the provider's array
order.
Rerank only the compact best authorized chunk plus configured neighbors; returned
answer evidence may be wider, but must not inflate the cross-encoder input.
Context-group-expanded rows, which have no retrieval anchor, rerank their leading
chunk plus up to `evidenceNeighborChunks` following chunks, never wider than their
returned evidence.
Pin `RETRIEVAL_EVIDENCE_POLICY` in every benchmark report when either behavior
changes, so historical quality and latency remain comparable.
Treat provider, model, reranking revision, instruction, candidate budget, minimum
score, diversity lambda, and weighted first-stage/reranker rank fusion as one
reproducible deployment configuration. `LORE_RERANK_WEIGHT=1` is pure reranking;
smaller calibrated values retain more of the deterministic hybrid order.
`LORE_EVIDENCE_NEIGHBOR_CHUNKS` may include zero to two adjacent chunks around the
authorized anchor chunk for returned/reranked context. It defaults to zero and must
stay inside the same visible Memory; calibrate its quality/token tradeoff locally.
`LORE_EVIDENCE_TOP_CHUNKS` may retain one to five independently ranked chunks from
that visible Memory before neighbor expansion. It defaults to one; calibrate it on
evidence-level answer recall rather than Memory-id recall, and keep the bounded
reader/reranker context cost in evaluation metadata.
If `topChunks * (2 * neighborChunks + 1)` covers a visible Memory's entire chunk
count, evidence may include that whole Memory in ordinal order; never cross the
Memory/RLS boundary, and do not make this expansion unbounded. Evaluate this with
exact answer-evidence recall rather than treating a parent Memory-id hit as an
answerable result.
Equal lexical/dense candidate scores and final top-k scores prefer newer
`memory.updated_at`, then higher chunk ordinal, then id so ordered Memory logs keep
their latest equal-scoring fact. Optional
`LORE_RETRIEVAL_RECENCY_WEIGHT` widens to the configured second-stage candidate
budget and reciprocal-rank fuses relevance with visible Memory recency. It defaults
off and must be justified by a temporal/conflict-resolution benchmark; never enable
an unconditional recency boost for archival or timeless factual search.
`LORE_RETRIEVAL_FEEDBACK_QUERIES` is a zero-to-three deterministic chain-depth
budget. Each round extends the accumulated query with the strongest-overlap sentence
from one newly retrieved RLS-visible passage, excludes every prior anchor Memory,
and reapplies Actor context, Workspace, scope, time, metadata, and RLS filters.
Append only novel candidates without disturbing retained first-pass order. Keep the
leading 80% when the candidate pool is full, reserve at most the trailing 20% for
feedback, and never exceed the configured candidate budget. The first pass stays
fixed across rounds and all rounds share that one reserve in discovery order, so
later rounds only fill free reserve slots and never evict an earlier round's
bridge Memory (`iterative-tail-reserve-v3`). An explicitly configured
reranker may then reorder the expanded pool. It defaults to zero because
pseudo-relevance feedback can drift; benchmark each depth as a separate variant.
Optional query planning is configured once per deployment and defaults off. Keep the
original query, cap the total query count at five, deduplicate generated queries, and
run every expansion through the ordinary RLS-filtered candidate query. The planner
must never receive Memory content or broaden authorization. Planning failure must
fall back to the original query. Treat its provider, model, revision, instruction,
and query budget as versioned Evaluation metadata rather than a User/Workspace option.
Memory search/list may constrain `scope`, `updatedAfter`, and exclusive
`updatedBefore`, plus JSONB-containment `metadataFilter`. Apply these predicates to
every lexical and dense candidate source before top-k and keep them in the Actor/RLS
transaction; reranking must never restore a filtered result. `memories` has no
metadata GIN index (0011 dropped it): `jsonb @>` is not leakproof, so under
`lore_app`'s RLS policy it is always a filter and never an index condition, and the
index only cost every Memory write.
`tests/server/schema-revision-11-upgrade.test.ts` proves it with EXPLAIN under the
request role and `enable_seqscan=off`; do not add one back without first fixing that
request-path restriction and proving the win under `SET ROLE lore_app`.
Retrieval knobs are read once per process beside the cached providers; changing
them requires a restart. `RETRIEVAL_KNOBS` (`src/server/providers/retrieval-knobs.ts`)
defines every knob's variable, default, and bounds once: the server warns about an
invalid value and falls back (the reranker candidate limit clamps silently), and
every benchmark runner reads the same table through
`strictRetrievalKnobsFromEnvironment`, which refuses any invalid value, and hands
the whole table to the suite, so a benchmark's default run is the deployment
default; a `LORE_BENCHMARK_*` variable overrides one knob within its bounds. The
dense distance threshold is the exception where a retrieval suite declares its own
`thresholds` (retrieval-v1, LongMemEval-S, the LoCoMo retrieval diagnostic, and
MemoryAgentBench Accurate Retrieval): that sweep, or `LORE_BENCHMARK_THRESHOLDS`,
replaces `LORE_SEMANTIC_DISTANCE_THRESHOLD`. The LoCoMo QA, MemoryAgentBench Conflict,
and LongMemEval-V2 answer searches run at the deployment threshold;
`LORE_BENCHMARK_THRESHOLDS` changes only a LoCoMo QA run's setup retrieval diagnostic.
Dense candidate cosine distance defaults to `0.5`; a deployment may calibrate
`LORE_SEMANTIC_DISTANCE_THRESHOLD` from `0` through `2` without re-indexing. Do not
raise it merely to inflate candidate recall: no-answer false results are part of the
same quality gate.
The generation-scoped pgvector column and HNSW index are fixed at 1024 dimensions. Self-host operators
choose `LORE_EMBEDDING_PROVIDER` and `LORE_EMBEDDING_MODEL`; dimension and
preprocessing revision are Lore v1 protocol invariants. Never compare vectors unless
provider, model, and revision all match one active or rolling-deploy-compatible
generation. Embedding model selection is not a Workspace/User product setting. The
semantic query must filter to one generation and to visible rows before top-k, so
global HNSW traversal cannot mix incompatible spaces, and must never return a short
approximate answer (`lore.semantic_candidates` falls back to the exact comparison).
`lore-embedding-v2` is scoped to Qwen3/Ollama and applies Qwen3-Embedding's fixed
official retrieval instruction to query texts only; Qwen document texts and
canonical chunking remain unchanged. Google, OpenAI, and non-Qwen Ollama models
retain the v1 revision until their own preprocessing changes. Treat any future
query/document preprocessing change as a new protocol revision and deployment-wide
re-index, never as a benchmark-only or operator-tunable prompt.

## Deployment, observability, and the local service

- Self-hosting exports privacy-filtered OTLP only when explicitly configured.
  Cloudflare uses Wrangler native observability; never load the Node `@vercel/otel`
  SDK inside workerd. Cloudflare handles `/livez` and `/readyz` before OpenNext so
  orchestration health does not depend on application auth or rendering;
- Docker/Compose targets OSS self-hosting; OpenNext + two cache-disabled Hyperdrive
  bindings target CoreSpeed Cloud on Cloudflare Workers;
- `scripts/dev/local-service.ts` owns the native Apple Silicon development loop exposed
  by `bun run service:{up,down,restart,status,logs}`; keep its tests in
  `bun run service:test` and CI. It may idempotently extend an existing `.env` only
  when the complete native database block is absent, provisions distinct request and
  maintenance Postgres roles, and gives each managed process only its own database
  credential: every other `*_DATABASE_URL`, `LORE_*_PASSWORD`, `PG*`, and bootstrap
  secret is blanked for the Next app (including names from Next's development
  dotenv files) and deleted for the worker and reranker. The app and an optional
  managed llama.cpp reranker bind to
  `127.0.0.1` regardless of `LORE_BIND_ADDRESS`; use Docker or a manual deployment
  for network-reachable service. Keep native overrides under
  `LORE_LOCAL_POSTGRES_*`, `LORE_LOCAL_RERANK_*`, `LORE_LOCAL_SEARCH_MODE`, and
  `LORE_PORT`.
- Create the request pool (`createRequestPostgresDatabase`: at most two
  connections, never evicted while idle) inside each Worker request, queue batch,
  or cron run, and close it when that context ends (`waitUntil` after an API
  response, `finally` for queue and cron handlers). Do not cache a socket-backed
  Pool/Client globally across Worker requests. `LORE_POSTGRES_PIPELINE` (`1` or
  `0`) turns pg pipelining on or off; it defaults on for self-host and off on
  Workers until pipelined extended-protocol queries through Hyperdrive, errors and
  aborts included, have been measured.

## Benchmark and evaluation

Benchmark is part of the product quality system even without AutoDream.

- Keep a deterministic synthetic suite in the repository for CI and version
  comparisons.
- `evaluation/suites/retrieval-v1.json` is the end-to-end retrieval fixture
  (suite version 2 adds `cjk`, `cjk-mixed`, and `cjk-no-answer` categories plus a
  Bob-private Chinese tripwire aimed at the CJK substring channel; version 3 adds six
  `cross-lingual` cases and a `cross-lingual-no-answer` case, and gives each
  cross-lingual case `translations`, which only the `lexical+translations` and
  `hybrid+translations@<threshold>` variants search; the `+wrong-translations`
  variants give every case, no-answer cases included, the translations of the next
  case that has some and expects other Memories; every other variant scores the
  query alone). On 2026-10-20 with Ollama `qwen3-embedding:0.6b`, no reranker or
  planner, the 8 cross-lingual cases scored Recall@5 0 lexically and 1.0 with
  translations; hybrid at the default 0.5 threshold scored Recall@1 0.75 and
  Recall@5 1.0 with or without them, and at 0.35–0.45 translations raised Recall@1
  from 0.50–0.62 to 0.75–1.0, with no-answer accuracy unchanged. The two cases still
  second at 0.5 (`freeze-en`, `release-zh`) each rank the other's Memory, a
  same-language close distractor, first. Wrong translations (2026-10-21) left every
  positive case's Recall@5 unchanged, since RRF breaks ties toward the original
  query, but each one is a second question whose answer comes back: no-answer
  accuracy fell from 0.89–1.0 to 0, and hybrid@0.5 Recall@1 from 0.808 to 0.769.
  This is the worst case, a translation that means another question the Workspace
  answers; a word-choice slip mostly matches nothing. Query-to-translation cosine
  does not separate them on this model (own 0.62–0.89, wrong up to 0.72), so search
  has no agreement check; a reranker with `LORE_RERANK_MIN_SCORE` reads only the
  original question and is the guard. Run
  `bun run benchmark:retrieval` only with `BENCHMARK_DATABASE_URL` pointing to a
  disposable migrated database whose name contains `bench` or `benchmark`; the
  runner resets tenant data, writes through the native Memory module, embeds through
  leased maintenance, and searches under RLS.
- `evaluation/suites/retrieval-policy-v1.json` is the versioned model-facing
  retrieval invocation suite: must-call/must-not-call/must-clarify/drill-down
  cases with expected route, exact-revision binding, assistant outcome, and
  answer-evidence substrings. `bun run benchmark:retrieval-policy` runs live
  model trials against deterministic fixture evidence through Lore's real MCP
  schemas via Codex exec or `--runner claude` (Claude Code CLI). The
  `host-policy` variant applies the production grounding gate, including the
  deterministic clarification short-circuit; reports pin the grounding policy
  revision and score invocation behavior separately from outcome and
  answer-evidence checks. It never measures retrieval quality below the
  orchestration layer — that remains `benchmark:retrieval`. A failed live trial
  is recorded as an `error` outcome (fails Pass, excluded from behavior/latency
  metrics, non-zero exit) instead of aborting the run. The Claude runner loads no
  setting sources, skills, or built-in tools, allows only the fixture's MCP tools,
  and passes only CLI authentication/network environment.
- The retrieval runner reports Recall@1, Recall@K, MRR, nDCG, no-answer accuracy,
  false-result count, warm mean/p50/p95 latency, misses, and threshold sweeps for
  the active deployment embedding space. Bob-owned private fixture Memories are
  forbidden tripwires in every query and any leak exits non-zero.
- When a reranker is configured, the runner also measures the pre-rerank candidate
  pool and can sweep minimum scores and diversity lambdas in one indexed run via
  `LORE_BENCHMARK_RERANK_MIN_SCORES` and
  `LORE_BENCHMARK_RERANK_DIVERSITY_LAMBDAS`; rank fusion uses
  `LORE_BENCHMARK_RERANK_WEIGHTS`, candidate depth uses
  `LORE_BENCHMARK_RERANK_CANDIDATE_LIMITS`, and identical reranker calls are
  memoized only inside the benchmark process. That cache uses hashed keys and a
  bounded LRU (`LORE_BENCHMARK_CACHE_ENTRIES`, default 2,000) so large sweeps cannot
  retain every candidate passage in key strings.
- Every retrieval variant records its provider calls and benchmark-cache deltas in
  `providerExecution`. Quality metrics remain valid on a cache hit, but only variants
  with `latencyComparableToOnline=true` may be reported as live provider latency.
- `LORE_BENCHMARK_RETRIEVAL_FEEDBACK_QUERIES=1..3` adds hybrid feedback,
  planner+feedback, reranker+feedback, and combined variants while preserving the
  no-feedback baselines and RLS hard gate.
- Benchmark reports record exact planner/reranker instructions and retrieval knobs,
  plus actual embedding, planning, and reranking request/input character counts as
  provider-neutral cost drivers. Reader and judge transports report provider token
  counts when their APIs return usage; character counts are not presented as billing tokens.
- `LORE_BENCHMARK_RETRIEVAL_LIMITS` adds first-stage depth variants without a
  reranker. Use it to measure candidate recall ceilings before spending model time
  on wider cross-encoder pools; it is a benchmark setting, not a deployment limit.
- LongMemEval-V2 `--retrieval-only` is a local diagnostic over questions with a
  literal reference-answer trajectory anchor. It reports anchor Recall@1/Recall@K/MRR,
  leaves reader/accuracy null and `scoreComplete=false`, and must never be presented
  as the official end-answer benchmark score.
- `bun run benchmark:memoryagentbench:accurate` runs a pinned Accurate Retrieval
  diagnostic. RULER `Document N` boundaries are preserved before each document is
  split into independent Lore Memories with the versioned, structure-aware
  1,200-code-point chunker, preventing cross-document false anchors. It chooses one
  literal-answer anchor using query overlap, the most specific accepted reference,
  answer/query proximity, and conservative English subject normalization; it skips
  nonliteral questions and records anchor
  coverage. The default is one 20-question RULER row; do not present its retrieval
  metrics as the official generated-answer score.
- External benchmark answer tripwires are Bob-private RLS canaries. Keep their exact
  chunks and ownership validation. Memory-based tripwires do not enqueue embeddings
  that Alice cannot see. LongMemEval-V2 is the deliberate exception: its Bob-private
  Episode tripwire uses the same vector path and is included in the candidate source
  scope so semantic RLS is tested rather than bypassed by benchmark filtering.
- `LORE_BENCHMARK_EMBEDDING_DIMENSIONS` runs a retrieval benchmark against a
  disposable database whose schema was generated at a non-lore width through
  `tools/evaluation/retrieval/migrate-dimensions.ts` (the audited 1024→N transform of
  the baseline; the four `length(path) <= 1024` checks stay). It exercises the
  engine's host-baked `embeddingDimensions` option the way a non-lore host's
  own chain does (CoreSpeed HaaS: 1536). It is a benchmark setting: deployments
  keep the 1024 protocol invariant and still reject `LORE_EMBEDDING_DIMENSIONS`.
- Synthetic benchmark reruns may set `LORE_BENCHMARK_REUSE_INDEXED=1`; the runner
  validates exact content/owner/scope and active embedding-space completeness before
  reusing data. LongMemEval exposes the same behavior as `--reuse-indexed`.
- `bun run benchmark:longmemeval` runs the official cleaned LongMemEval data fully
  locally through the same native benchmark path. Dataset manifests pin the
  upstream revision, byte length, SHA-256, license, and session granularity;
  downloaded data stays ignored under `evaluation/datasets/`. Every question is a
  separate Workspace, every conversation session is an Alice-owned private Memory,
  and a Bob-owned private answer tripwire preserves the RLS hard gate. A session
  larger than the canonical 32k-character content bound (five exist in the S
  split) splits greedily at turn boundaries into part Memories; the first part
  keeps the session key and later parts carry `anchorKey` back to it, which the
  runner resolves at scoring time so any-part retrieval counts as the session at
  that rank without inflating the expected-id denominator. The oracle
  split is only a low-cost smoke test; comparable retrieval scores use the `s` or
  `m` cleaned haystack split. `--reuse-indexed` verifies the exact selected corpus
  before rerunning retrieval-only ablations. Official retrieval comparison skips 30 abstention
  questions; the adapter scores every `_abs` question as an `abstention`-category
  no-answer case and records the policy in provenance, so Lore reports positive
  retrieval and no-answer accuracy separately. `noAnswerAccuracy` is null when a
  suite has no no-answer cases.
- `bun run eval` (`tools/evaluation/harness/`, README there) is the harness for
  judging a product change. It runs the shipped Memory path on fixed, SHA-ordered
  stratified tiers of LongMemEval-S and LoCoMo (smoke: retrieval only; standard;
  full) and gates a candidate (default: the working tree) against a base ref. A
  ref runs in its own worktree with this checkout's harness and width transform
  (`tools/evaluation/retrieval/migrate-dimensions.ts`, which skips SQL comments)
  copied over it.
  - **Rule:** pre-registered in `stats.ts`. A significant paired loss, or any
    isolation failure, is `regressed` (exit 1). `improved` needs a significant
    gain and no category regression. Everything else is `no-evidence`, which
    never counts as an improvement.
  - **One shared server:** `LORE_EVAL_SERVER_URL` names the PostgreSQL server
    that holds everything.
    - `lore_eval_store` caches embeddings by text, and answers and verdicts by
      exact input, so a gate pays only for cases whose evidence changed.
    - One `lore_eval_bench_<dims>_<digest of db/migrations>` database per
      migration chain holds seeded corpora, never truncated. Each Unit is seeded
      under an advisory lock.
    - The team uses the Railway `lore-benchmarks` Postgres (URL from the team,
      never committed), so every sandbox starts warm.
    - `bun run eval gc` drops Workspaces no run used in 14 days.
    - `bun run eval warm --from-database <name>` copies a Lore database's
      vectors read-only. The frozen `lore_longmemeval_bench_1536` is a source
      only, never written.
  - **Reuse is proved, not assumed.** Run ids hash the code each checkout
    imports (`code.ts`), not a ref name or revision constant. Corpus Workspaces
    hash the ingest code plus each Unit's records, and are checked for full
    vector coverage before use. Every report lists each step's provenance:
    - where it ran, and whose lore-core it loaded;
    - Units seeded and reused;
    - embeddings, answers, and verdicts from the store and new.
    State reuse only from those lines.
  - **Systems:** `--system memory-search` (default) stores each record as a
    Memory, with the record's `occurredAt` when the dataset states one (each
    LongMemEval-S session's and LoCoMo session's own clock), and asks one search.
    Each passage carries its Memory's occurredAt, which the reader sees as an
    `occurred-at` attribute on its `<evidence>` tag, as an agent sees the field in
    every `lore_search` result. In a 500-question LongMemEval-S comparison on
    2026-10-22, showing each passage's session time raised answers from 57.0% to
    60.4% (23 fixed, 6 broken, p = 0.0023; temporal-reasoning 47.2% to 57.5%), because
    a session's date is written only at the top of its first chunk. `--system memory-sources` also stores each
    source as an Observation the record's Memory cites, and reads those sources
    after the search. It lays them out as the checkout's SDK does: with an
    `attachMemorySources` export, each Memory then its sources; without it (main),
    every Memory first, as `lore_search` then `lore_read_evidence` returns them. Use it with `--dataset longmemeval-s-facts`, the frozen corpus's fact
    Memories (pinned export). The frozen corpus's tripwire fact restates the gold
    answer and is never a record.
  - **Before claiming a change helps:** run `bun run eval gate --base
    origin/main --tier standard` and put the report in the PR.
- `tools/evaluation/retrieval/run-memory-evidence.ts` pairs the frozen LongMemEval-S
  fact Memories with raw Episode evidence. `run-memory-source-expansion.ts` replays
  that run's saved Memory top 10 verbatim and adds raw text from a re-seeded
  disposable 1536-dimension database, never cutting Memory evidence inside the
  reader cap (`docs/research/memory-source-expansion.md`). Its fact-to-session
  mapping is benchmark metadata; production Memories have no Observation link yet.
  Arms pair only within one answer profile. A Codex judge on a ChatGPT login cannot
  run `gpt-4o`, so the `gemini-codex` profile (direct Gemini reader, GPT-5.5 judge)
  re-answers Memory-only and is not comparable to GPT-4o-judged scores.
- `evaluation/external/longmemeval-v2.json` pins the newer V2 questions, haystacks,
  and 1.2 GB textual trajectory file. `benchmark:longmemeval-v2:fetch` defaults to
  metadata-only and requires an explicit `small`/`medium` argument before fetching
  trajectories. `benchmark:longmemeval-v2` is a local fixed-reader run: it deduplicates
  shared trajectories, constrains each question with the pre-top-k metadata filter,
  uses Bob-private tripwires, and reports deterministic answer accuracy, latency,
  and tokens. Metadata fetches also pin and verify all 29 question screenshots. It
  defaults to all 295 deterministic cases, including the one image-backed case. The reader's
  domain-specific protocol and the abstention/gotcha judge rubrics are pinned to an
  upstream commit. Under `--include-judge-cases`, a separately configured benchmark
  judge adds all 128 abstention cases and 28 image-backed gotcha cases (451 total)
  and records its model, latency, reasons, and tokens. Fixed-reader adapters send
  verified question images inline to vision-capable OpenAI-compatible or Google
  models; without a judge, judge cases remain unresolved and `scoreComplete` is false.
  The built-in `lore-portable-deterministic-v3` reader profile uses a character
  budget and temperature 0, so reports must not label it as the paper's sampled,
  Qwen-token-budgeted official reader. v3 separates retrieved trajectories with a
  budgeted blank line; v2 reports concatenated them and are not comparable. Record prompt hashes, decoding, transport,
  image routing, and context-budget units in every result. The runner preserves
  each rendered trajectory exactly across bounded workflow Episodes/Observations,
  indexes them through the separate revisioned Episode-evidence module, groups
  results back by trajectory identity, and includes Bob-private Episode tripwires
  inside the pre-top-k source scope. It never stores a raw trajectory as Memory.
- `evaluation/external/memoryagentbench.json` pins the MIT-licensed
  MemoryAgentBench Conflict Resolution split. The fetcher materializes only its
  verified 3.2 MB JSONL form. The local runner preserves fact order in incremental
  private Memories, alternates multi-hop/single-hop sources by default, plants
  Bob-private answer tripwires, and reports the official normalized
  `substring_exact_match`. Full 800-question runs are explicit; the default plan is
  a low-resource 40-question / 58-Memory evaluation. `--retrieval-only` requires no
  generative reader and reports the latest literal-answer fact Memory's Recall@1,
  Recall@K, and MRR as a non-official retrieval diagnostic; all public questions
  have a verified literal anchor.
- `evaluation/external/locomo.json` pins the final ACL 2024 ten-conversation
  LoCoMo release by commit, byte length, and SHA-256. The CC BY-NC 4.0 dataset
  remains under ignored local benchmark storage and requires license review for
  commercial evaluation. `benchmark:locomo:retrieval` maps dialog turns to
  Alice-private Memories and runs annotated-evidence retrieval variants. The
  canonical `benchmark:locomo` profile scores only categories 1-4 (1,540 cases)
  with the original normalized token-F1 semantics and an NLTK 3.8.1-compatible
  Porter stemmer; it is not the complete three-task LoCoMo benchmark. Category 5
  is excluded: 444 of 446 upstream rows omit the `answer` field, the released
  option order is unseeded, and every repaired item has the same unanswerable gold
  label, so an always-abstain reader scores 100%. Preserve raw and unresolved
  evidence annotations and report retrieval recall separately from answer F1.
  `--skip-retrieval-diagnostic` may avoid a
  duplicate setup sweep only when an exact retrieval report is retained
  separately; the QA run must still execute real search for every question and
  must record `setupDiagnosticSkipped: true` rather than importing unverified
  setup metrics.
- The pinned local 4B LoCoMo ablation found Qwen3-Reranker-0.6B Q8 improved answer
  F1 on both `conv-26` and held-out `conv-30`, while planner+reranker was slower and
  worse than reranker alone. Treat this as a named 35-question quality profile, not
  a deployment default; reranking still regressed the Conflict workload.
- LoCoMo may run the off-by-default explicit context-group ablation with source
  `sessionNumber` plus numeric `sessionTurn`. It preserves a configured count of
  ordinary hybrid candidates, expands only groups seeded by visible results, and
  reapplies Workspace, scope, time, metadata, and RLS filters. This is a Lore
  adaptation of HiGMem's natural hierarchy idea, not its generated Event hierarchy;
  do not generalize it into a deployment default until full-category retrieval and
  answer runs pass without hiding multi-hop regressions.
- `ollama-listwise` is an experimental deployment-wide reranker, adapted from
  HiGMem's flat evidence selector without its automatic Event summaries. It sends
  only authorized compact passages under opaque ids, requires exactly one finite
  `[0,1]` score per id, pins deterministic Ollama controls, and fails open. Keep it
  off by default until a versioned suite proves quality, latency, and resident-memory
  gains over the 0.6B pairwise profile.
- Retrieval metrics may include Recall@K, MRR, and nDCG; isolation failures are
  hard failures, not a score that can be averaged away. The code-aware and joint
  Memory+Code evaluations exit non-zero on any isolation hard failure without
  `--strict`; `--strict` only adds the quality thresholds. The joint evaluation's ablation
  variants compose production policy steps; contextual impact is measured with the
  production `contextualDependencyFingerprints` (`src/modules/context/retrieval.ts`),
  never a copy.
- Workspace-owned evaluation suites follow the same RLS rules as Memories.
- Never centralize or export private production Memories for evaluation by default.
- Evaluation runs are read-only against production data. Any write/replay test uses
  an isolated evaluation Workspace or disposable database. Runs execute in their
  request. A run still `running` after `EVALUATION_RUN_TIMEOUT_SECONDS` (1 hour)
  fails with a content-free reason when it is read or before the User's next run,
  and a live run stops itself at that deadline. An isolation leak outranks expiry:
  its metrics and isolation error are recorded even if a reader already expired
  the run. `GET /evaluations/suites` returns
  pages of at most 100 with `x-lore-next-cursor`.
- Benchmark-only readers support native Ollama. Pin its model digest and deterministic
  request controls in the report, require loopback plus a locally listed non-cloud
  model, use bounded residency during warm runs, explicitly unload on exit, and never
  download a model as an implicit benchmark side effect. MemoryAgentBench's
  official `substring_exact_match` strips only ASCII `string.punctuation`, as
  upstream does.
- MemoryAgentBench may enable benchmark-only structured post-retrieval assembly for
  explicitly versioned current-value questions. Store exactly one numbered fact per
  Memory for that profile, then compact only RLS-authorized returned Memory evidence
  to a fact-level BM25 top-10 pool; validate copied fact text
  against that pool, derive freshness serials from source evidence rather than trusting
  model-generated numbers, and then apply max(serial) deterministically. Multi-hop CAR
  must run a fresh RLS-authorized Lore search for every resolved hop and cap the
  decomposition at six hops. Reports retain decomposition, per-hop trace, extra search
  latency, raw extraction, source/pool counts, and the original paper plus official-code
  commit. Do not apply it to general temporal questions or present this evaluator path
  as automatic production consolidation.

### Graph renderer stress dataset

The renderer stress dataset is intentionally separate from the product schema.
Create a disposable database whose name contains `bench` or `benchmark`, then run:

```bash
BENCHMARK_DATABASE_URL=postgres://localhost:5432/lore_graph_benchmark \
  bun run benchmark:graph:seed
```

The default dataset contains 5,000 nodes and 105,000 unique undirected links in
the `graph_benchmark` schema. The seeder refuses to rebuild its schema in a
database without `bench` or `benchmark` in the name. It is renderer load data,
not a persisted Memory Affinity model and not an Evaluation Suite.

### Search latency dataset

`bun run benchmark:search-latency` times Memory search and Episode evidence search
(lexical and hybrid) as `lore_app` under RLS and, with `BENCHMARK_EXPLAIN=1`, prints
each Memory search plan; with
`BENCHMARK_VERIFY=1` it also checks `lore.semantic_candidates` and
`lore.episode_evidence_candidates` against their reference statements. Seed a
migrated disposable `bench` database first with
`tools/evaluation/database/search-latency-corpus.sql` (its header gives the command).
Its embeddings are random vectors: they measure cost, never retrieval quality, so
never report its numbers as a quality score.

## Toolchain, tests, and pull requests

The existing application uses:

- Next.js 16 (App Router), React 19, Hono, Bun 1.4.2+ for self-host runtimes,
  package management, tooling, and tests; TypeScript 7;
- dbmate 2.35 for transactional migration parsing/application and `pg` for runtime
  PostgreSQL transactions; Lore has no runtime ORM;
- SWR 2 for the native browser read/mutation cache, jose, Biome, and Vitest;
- a Vercel/Geist visual system: `#fafafa` canvas, `#171717` ink, `#ebebeb`
  hairlines, Geist Sans/Mono, flat 12px cards, and 6px controls.

`bun.lock` is the only dependency lockfile. Bun installs dependencies and runs
self-host application/maintenance processes, TypeScript scripts, builds, and tests.
CLI commands use `bun --bun` where needed to override dependency Node shebangs;
`bunfig.toml` also sets `[run] bun = true`. Docker uses the pinned Bun image and
runs the generated standalone `server.js` and maintenance bundle with Bun.
The Cloudflare bundle executes on workerd. Do not add an
npm/pnpm/Yarn lockfile or claim that Cloudflare runs Bun/Node as a process.
Keep credential-sensitive script and CLI/MCP entrypoints on `--no-env-file`;
the local service manager explicitly reads its environment and filters credentials
for each child. `node:` compatibility imports do not require a Node process.
Core and the TypeScript SDK remain reusable libraries: preserve their standard
module contracts and do not introduce Bun-only APIs into their portable code.

Under `tools/` and `scripts/`, an executable entrypoint is named as a verb phrase
(`run-retrieval.ts`, `fetch-locomo.ts`, `seed-graph-benchmark.ts`,
`evaluate-code-aware-memory.ts`, `check-design-system.ts`, `migrate-dimensions.ts`)
and a library is named as a noun phrase (`retrieval.ts`, `retrieval-suite.ts`,
`locomo.ts`, `retrieval-policy.ts`). Never distinguish the two by word order alone:
`benchmark-retrieval.ts` beside `retrieval-benchmark.ts` is the failure this rule
exists to prevent, because "benchmark" reads as both verb and noun.

TypeScript 7.0.2 is the workspace compiler. `tools/sdk-codegen` deliberately keeps
TypeScript 5.9.3 isolated as a library dependency: `openapi-typescript` 7.13 uses
the legacy compiler API (`factory`/`createPrinter`), which the TypeScript 7 package
does not expose. Do not replace that dependency with the workspace compiler until
the generator supports its API.

All handwritten JavaScript-family source, including tooling and `next.config.ts`,
must use TypeScript/TSX. Keep generated JavaScript outputs in their native format.
`bun run typecheck` checks both the application and
`scripts/tsconfig.json`; tooling uses Bun types with ESNext/bundler resolution,
checked indexed access, exact optional properties, erasable syntax, and explicit
`.ts` imports. Keep Next/Cloudflare ambient declarations out of that tooling
configuration: their global `ProcessEnv` augmentation incorrectly requires
deployment variables in isolated child environments. The two scripts that import
application modules
(`smoke-memory-core.ts` and `embedding-generation.ts`) stay in the app typecheck.
Do not substitute `any`, unchecked casts, or suppressed diagnostics for input
validation or accurate types.

Next.js 16 keeps development output in `.next/dev`, separate from production
build output. A production build no longer clobbers the running dev manifest, but
do not treat generated `.next` or `.open-next` output as source or commit it.

`src/types/cloudflare-env.d.ts` is the exception: it is the checked-in generated
binding and Workerd type contract, kept beside the other ambient declarations
rather than in the repository root. Regenerate it with `bun run cf:typegen` after changing
`wrangler.jsonc` or `.dev.vars.example`.

### Commands

These commands remain the current verification loop:

```bash
bun run dev        # localhost:3000
bun run db:migrate # preflight/adopt, then apply checksum-protected dbmate migrations
bun run db:preflight # validate server/schema/history before migration
bun run db:bootstrap # migrate + provision separate request/maintenance logins
bun run db:backup # create an operator-owned PostgreSQL custom-format backup
bun run db:restore # restore into an explicitly named target database
bun run db:pitr:check # verify PostgreSQL WAL/PITR prerequisites
bun run db:embedding:report # report build-generation coverage
bun run db:embedding:activate # atomically activate one complete generation
bun run db:embedding:requeue-dead # count, or with --apply re-arm, one generation's dead embedding jobs
bun run benchmark:graph:seed # rebuild an isolated renderer stress database
bun run benchmark:search-latency # time Memory search under RLS on a seeded bench database
bun run benchmark:retrieval # benchmark retrieval in an isolated migrated database
bun run benchmark:longmemeval:fetch # download and verify the pinned cleaned S split
bun run benchmark:longmemeval # run LongMemEval-S locally against Lore
bun run benchmark:longmemeval-v2:fetch # fetch pinned V2 metadata or an explicit trajectory tier
bun run benchmark:longmemeval-v2 # run the fixed-reader V2 profile locally
bun run benchmark:locomo:fetch # fetch the pinned CC BY-NC ACL 2024 dataset
bun run benchmark:locomo # run the local categories 1-4 QA/F1 profile
bun run benchmark:memoryagentbench:fetch # fetch the pinned Conflict Resolution slice
bun run benchmark:memoryagentbench # run the local conflict/multi-hop profile
bun run eval gate --base origin/main --dataset locomo,longmemeval-s --tier standard # judge a change against main (LORE_EVAL_SERVER_URL: the shared eval server)
bun run typecheck  # generate Next types, then check application and Bun scripts
bun run lint       # biome check .
bun run format     # biome check --write .
bun run architecture:check # enforce UI/SDK/API/Core dependency boundaries
bun run design:check # enforce and self-test the Lore UI contract
bun run sdk:generate # regenerate TypeScript contracts and package versions
bun run sdk:check  # fail when generated developer contracts drift
bun run test       # application and Core tests with Vitest
bun run build:packages # build the TypeScript SDK, CLI, and external MCP packages
bun run packages:smoke # pack/install/import the release artifacts
bun run build      # Next production, maintenance, and developer-package builds
bun run build:maintenance # bundle the self-host Bun maintenance entrypoint
bun audit --audit-level=high # dependency vulnerability gate
bun run preview:cloudflare # build and preview through workerd
```

Before opening a PR, design:check, typecheck, lint, test, build, packages:smoke,
and the deployment dry runs must all pass.

### Known test and build traps

- `tests/support/memory-context.ts` caches a migrated, seeded PGlite snapshot per
  isolated test module and restores a fresh database for every context. Preserve
  that isolation; migration tests must still execute migrations on empty databases.
  Both Vitest configs enable `experimental.fsModuleCache` (the Vitest 4 API).
  Clear stale module caches with `bun --bun vitest --clearCache`; cached modules never
  replace test execution. CI's stable `check` gate requires every validation
  job to succeed; cache hits must not skip their checks.
- A `vi.fn()` fetch stub accepts any receiver, but browsers reject `window.fetch` called
  with one ("Illegal invocation"), and Bun's fetch accepts it too, so neither the stub nor
  the CLI/MCP can catch a transport that calls `this.fetch(...)`. The SDK therefore calls
  its fetch detached; `tests/ui/sdk.test.ts` pins that with a receiver-checking stub.
- `tests/modules/code/code-index.test.ts` builds real Git fixtures with `git add`, so a
  user-level global gitignore (`~/.config/git/ignore` or `core.excludesfile`)
  that excludes fixture paths like `dist/` silently drops files from the
  committed tree and fails the manifest test. GitHub runners have no such
  file; a dev box or agent VM might. Neutralize with
  `XDG_CONFIG_HOME=/tmp/empty` when the failure reproduces on `main`.
- `bun run lint` silently checks nothing when the working tree sits under a path
  containing `/tmp`, because `biome.json` excludes `**/tmp`. The same happens in
  every agent worktree under `.claude/worktrees/` — `biome.json` also excludes
  `**/.claude` and `**/.worktrees` — so lint from such a checkout must run from a
  worktree added at a neutral path. "Checked 0 files" means the path excluded
  everything, not that the tree is clean.
- Running `bun run build` while `next dev` is live can still break an individual
  route in the dev server even though Next 16 keeps dev output under `.next/dev`.
  Observed symptom: one API route starts returning the catch-all page — HTTP 200
  with `content-type: text/html` — so the browser fails on
  `Unexpected token '<', "<!DOCTYPE "… is not valid JSON` while every neighbouring
  route still serves JSON. `bun run service:restart` clears it. Check
  `tmp/local-service/app.log` for the dev server's own output; `service:logs` shows
  the maintenance worker only.
- `service:restart` kills the maintenance worker mid-job, leaving a leased Code
  Index job stranded in `processing` until its lease expires. A `processing` row is
  not proof of active work — check the worker's CPU before concluding it is indexing.
- `tsconfig.json` sets `incremental: true`, so `bun run typecheck` can report success
  purely from a stale build-info file. `tsBuildInfoFile` keeps it out of the repository
  root, so any bisect over dependency, generated-type,
  or `tsconfig` changes must `rm -f .next/cache/tsconfig.tsbuildinfo .next/cache/.tsbuildinfo .next/cache/scripts.tsbuildinfo` between
  runs, or it measures the cache instead of the change. `skipLibCheck: true` compounds
  this: a conflict between two `.d.ts` files is silent at the declaration site and only
  surfaces as errors at unrelated call sites.
- `src/middleware.ts` must keep that name. Next 16 deprecates `middleware` in favour
  of `proxy`, but the rename is not cosmetic: a `middleware.ts` compiles to the edge
  runtime while a `proxy.ts` compiles to the Node.js runtime, and `runtime` is not
  configurable in a Proxy file. OpenNext then has to bundle a Node.js middleware and
  fails on `Could not resolve "@opentelemetry/api"`, so `opennextjs-cloudflare build`
  breaks. Verify `.next/server/middleware-manifest.json` still lists an edge
  entrypoint after touching this file, and migrate to `proxy.ts` only together with a
  green Cloudflare bundle. Moving the file into `src/` is safe on its own, and Next's
  own `src` guidance asks for it there.
  `bun run smoke:next` asserts an unauthenticated `GET /` is 401, which is the only
  check that proves the file still runs at all. Its matcher must keep excluding
  `/api` and `/api/*` except `/api/prototype/*`: Next clones every non-GET body
  that reaches middleware and truncates it at `proxyClientMaxBodySize` (10 MB),
  which broke large Workspace imports. `tests/server/middleware.test.ts` compiles
  the matcher with Next's `getMiddlewareMatchers`.
- Bun 1.3.x segfaults in `next build` and can kill a Vitest worker under the
  default worker count; use the required Bun 1.4.2+. With mise, a global 1.3.x pin
  can shadow it: put `~/.local/share/mise/installs/bun/1.4.2/bin` first on `PATH`
  (or fix the pin) before building or running the full suite.
- Wrangler upgrades must regenerate `src/types/cloudflare-env.d.ts` and pass a fresh
  typecheck. Wrangler 4.123.0's workerd generated `declare const Buffer: any`,
  which collided with the runtime types and broke `Buffer.toString(encoding)`.
  Wrangler 4.134.0 / workerd `1.20260917.1` no longer emits that declaration;
  the generated types work without declaration patches or type suppressions.
- Voyage's SDK stays at `voyageai` 0.1.0. Releases 0.2.0 through 0.4.0 route
  the public client through local inference exports, causing Wrangler to resolve
  the optional `@huggingface/transformers` dependency even for hosted reranking.
  Do not add local ONNX/transformer dependencies or bundler stubs to the Worker;
  require a successful Cloudflare dry run before upgrading this SDK.

### Why an agent cannot merge

- **An agent cannot merge this repository, and that is not a misconfiguration.**
  `main` requires at least one approving review, the agent opens the PR as
  `corespeed-agent-ensemble[bot]`, and GitHub forbids approving your own PR. That
  account also holds no repository permission at all
  (`admin`/`maintain`/`push`/`triage`/`pull` are all false; reading
  `branches/main/protection` returns 403), so `gh pr merge --admin` is not a
  fallback. When `gh pr view` reports `mergeable=MERGEABLE` with
  `mergeStateStatus=BLOCKED` and `reviews=0`, the work is finished and the only
  missing input is a human `Approve` or an independent reviewer identity. Say so
  and stop; do not look for a bypass.
