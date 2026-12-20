import { parseArgs } from "node:util";
import {
  type CreateMemoryProposalInput,
  LORE_CONTRACT,
  LoreApiError,
  LoreClient,
  type LoreClientOptions,
  loreConfigurationFromEnvironment,
  MEMORY_CONTENT_LIMITS,
  type MemoryScope,
  type RecordEpisodeInput,
  type UpdateMemoryInput,
} from "@corespeed/lore-sdk";
import { type readLogin, removeLogin } from "./credentials.js";
import { LORE_CLI_VERSION } from "./generated/version.js";
import { login, mcpHeaders } from "./login.js";
import { readBoundedUtf8Stdin } from "./stdin.js";

export { LORE_CLI_VERSION };

export interface LoreCliIo {
  stdin(): Promise<string>;
  stderr(value: string): void;
  stdout(value: string): void;
}

export interface RunLoreCliOptions {
  readLogin?: typeof readLogin;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: LoreClientOptions["fetch"];
  io?: LoreCliIo;
}

const HELP = `Lore CLI ${LORE_CLI_VERSION}

Usage:
  lore [--url URL] [--workspace UUID] [--pretty] <command>

Commands:
  login [--no-browser] [--client codex] [--client claude] | login --client none
  logout
  workspace list
  workspace create <name>
  memory list [--limit N] [--cursor CURSOR] [--offset N] [--scope shared|private]
  memory search <query> [--translation TEXT]... [--limit N] [--scope shared|private]
  memory search --stdin [--translation TEXT]... [--limit N] [--scope shared|private]
  memory remember <content> [--scope shared|private] [--title TEXT] [--gloss TEXT] [--occurred-at TIME] [--metadata JSON] [--idempotency-key KEY]
  memory remember --stdin [--scope shared|private] [--title TEXT] [--gloss TEXT] [--occurred-at TIME] [--metadata JSON] [--idempotency-key KEY]
  memory propose create <content>|--stdin [--scope shared|private] [--title TEXT] [--gloss TEXT] [--occurred-at TIME] [--metadata JSON] [--evidence UUID] [--observation-evidence UUID] [--code-evidence ARTIFACT_UUID:RELATIONSHIP] [--idempotency-key KEY]
  memory propose update <memory-id> --version N [--content TEXT|--stdin] [--scope shared|private] [--title TEXT|--no-title] [--gloss TEXT|--no-gloss] [--occurred-at TIME|--no-occurred-at] [--metadata JSON] [--evidence UUID] [--observation-evidence UUID] [--code-evidence ARTIFACT_UUID:RELATIONSHIP] [--idempotency-key KEY]
  memory get <memory-id>
  memory update <memory-id> --version N [--content TEXT|--stdin] [--scope shared|private] [--title TEXT|--no-title] [--gloss TEXT|--no-gloss] [--occurred-at TIME|--no-occurred-at] [--metadata JSON] [--idempotency-key KEY]
  memory forget <memory-id> --version N [--idempotency-key KEY]
  memory link <source-memory-id> <target-memory-id> [--kind KIND] [--weight N] [--metadata JSON]
  memory unlink <source-memory-id> <target-memory-id> [--kind KIND]
  memory links <memory-id> [--direction outbound|inbound] [--limit N] [--cursor CURSOR]
  memory cite <memory-id> <observation-id>
  memory uncite <memory-id> <observation-id>
  memory evidence <memory-id>
  memory sources <memory-id>... [--max-characters N]
  episode search <query>|--stdin [--translation TEXT]... [--limit N] [--scope shared|private] [--metadata JSON]
  episode index <episode-id>
  episode list [--limit N] [--cursor CURSOR] [--kind conversation|workflow|document|event] [--scope shared|private]
  episode record --stdin [--idempotency-key KEY]
  episode get <episode-id>
  episode forget <episode-id> [--idempotency-key KEY]
  code dependencies callers|callees --repository KEY --commit OID (--symbol SYMBOL|--path PATH) [--limit N]
  capabilities
  readiness

Connection environment:
  LORE_URL                 Default: http://127.0.0.1:3000
  LORE_WORKSPACE_ID        Default Workspace for scoped commands
  LORE_AGENT_TOKEN         Lore Agent bearer credential
  LORE_BASIC_PASSWORD      Single-operator password
  LORE_BASIC_USERNAME      Optional Basic username; default: lore
  LORE_ACCESS_TOKEN        Cloudflare Access gateway client token
  LORE_ACCESS_CLIENT_ID    Cloudflare Access gateway service-token client id
  LORE_ACCESS_CLIENT_SECRET  Cloudflare Access gateway service-token client secret
  LORE_REQUEST_TIMEOUT_MS  Total request deadline; default: 30000, max: 300000
  LORE_ALLOW_INSECURE      Explicitly allow authenticated non-loopback HTTP

Use login to store a credential on this computer. Environment credentials take priority.
Use logout to remove the local credential. Revoke access in Agents. Prefer
--stdin for private query, Memory content, or Episode JSON. Reuse --idempotency-key when retrying
a mutation after an unknown response outcome. A Link is addressed by its source,
target, and --kind (default: ${LORE_CONTRACT.defaults.memoryLinkKind}), so link is safe to repeat; it replaces an
existing Link, so an omitted --weight becomes ${LORE_CONTRACT.defaults.memoryLinkWeight} and omitted --metadata becomes {}.
A repeated unlink reports not_found once the Link is gone. Repeat --translation
(at most ${LORE_CONTRACT.limits.memorySearchTranslations}) to search the same question in other languages; Lore returns one ranking.
--occurred-at is when the event a Memory records happened, not when it is written:
an RFC 3339 date-time with an offset, such as 2023-05-26T10:00:00Z.
`;

class CliUsageError extends Error {
  override name = "CliUsageError";
}

const MAX_MEMORY_CONTENT_CHARACTERS = MEMORY_CONTENT_LIMITS.maximumCharacters;
const MAX_MEMORY_TITLE_CHARACTERS = LORE_CONTRACT.limits.memoryTitleCharacters;
const MAX_MEMORY_GLOSS_CHARACTERS = LORE_CONTRACT.limits.memoryGlossCharacters;
const MAX_PROPOSAL_EVIDENCE = LORE_CONTRACT.limits.memoryProposalEvidence;
const CODE_EVIDENCE_RELATIONSHIPS = LORE_CONTRACT.vocabularies.codeEvidenceRelationships;
type CodeEvidenceRelationship = (typeof CODE_EVIDENCE_RELATIONSHIPS)[number];
const EPISODE_KINDS = LORE_CONTRACT.vocabularies.episodeKinds;
type EpisodeKind = (typeof EPISODE_KINDS)[number];

function isEpisodeKind(value: string): value is EpisodeKind {
  return (EPISODE_KINDS as readonly string[]).includes(value);
}

/** "a, b, or c" for usage messages. */
function listOf(values: readonly string[]): string {
  return `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`;
}

function defaultIo(): LoreCliIo {
  return {
    stdin: () => readBoundedUtf8Stdin(process.stdin),
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value),
  };
}

async function stdinValue(
  io: LoreCliIo,
  maximumLength: number,
  description: string,
): Promise<string> {
  const raw = await io.stdin();
  const value = raw.endsWith("\r\n")
    ? raw.slice(0, -2)
    : raw.endsWith("\n")
      ? raw.slice(0, -1)
      : raw;
  if (!value || value.length > maximumLength) {
    throw new CliUsageError(
      `${description} from stdin must contain 1 to ${maximumLength} characters`,
    );
  }
  return value;
}

function memoryContentValue(value: string): string {
  if (!value.trim()) {
    throw new CliUsageError("Memory content is required");
  }
  if (Array.from(value).length > MAX_MEMORY_CONTENT_CHARACTERS) {
    throw new CliUsageError(
      `Memory content may contain at most ${MAX_MEMORY_CONTENT_CHARACTERS} Unicode characters`,
    );
  }
  return value;
}

async function memoryContentFromStdin(io: LoreCliIo): Promise<string> {
  // stdin is already byte-bounded by readBoundedUtf8Stdin. Keep this first
  // bound loose so astral characters reach the code-point-aware public limit.
  return memoryContentValue(await stdinValue(io, 2_500_000, "content"));
}

function output(io: LoreCliIo, value: unknown, pretty: boolean): void {
  io.stdout(`${JSON.stringify(value, null, pretty ? 2 : undefined)}\n`);
}

function requiredPosition(positionals: string[], index: number, description: string): string {
  const value = positionals[index]?.trim();
  if (!value) throw new CliUsageError(`${description} is required`);
  return value;
}

function exactPositionals(positionals: string[], count: number, usage: string): void {
  if (positionals.length !== count) throw new CliUsageError(`Usage: lore ${usage}`);
}

function allowedOptions(
  values: Readonly<Record<string, boolean | string | readonly string[] | undefined>>,
  commandOptions: readonly string[],
): void {
  const permitted = new Set([
    "allow-insecure",
    "help",
    "pretty",
    "url",
    "workspace",
    ...commandOptions,
  ]);
  const unexpected = Object.entries(values).find(
    ([name, value]) => value !== undefined && !permitted.has(name),
  );
  if (unexpected) throw new CliUsageError(`--${unexpected[0]} is not valid for this command`);
}

function optionEvidence(
  values: readonly string[] | undefined,
  name = "--evidence",
): string[] | undefined {
  if (values === undefined) return undefined;
  if (values.length > MAX_PROPOSAL_EVIDENCE) {
    throw new CliUsageError(`${name} may be repeated at most ${MAX_PROPOSAL_EVIDENCE} times`);
  }
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const normalized = values.map((value) => value.trim().toLowerCase());
  if (normalized.some((value) => !uuidPattern.test(value))) {
    throw new CliUsageError(`${name} must be a UUID`);
  }
  return [...new Set(normalized)];
}

function optionCodeEvidence(values: readonly string[] | undefined):
  | Array<{
      artifactId: string;
      relationship: CodeEvidenceRelationship;
    }>
  | undefined {
  if (values === undefined) return undefined;
  if (values.length > MAX_PROPOSAL_EVIDENCE) {
    throw new CliUsageError(
      `--code-evidence may be repeated at most ${MAX_PROPOSAL_EVIDENCE} times`,
    );
  }
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const relationships = new Set<string>(CODE_EVIDENCE_RELATIONSHIPS);
  const normalized = values.map((value) => {
    const [rawArtifactId, relationship, extra] = value.trim().toLowerCase().split(":");
    if (!rawArtifactId || !relationship || extra || !uuidPattern.test(rawArtifactId)) {
      throw new CliUsageError("--code-evidence must be ARTIFACT_UUID:RELATIONSHIP");
    }
    if (!relationships.has(relationship)) {
      throw new CliUsageError(
        `--code-evidence relationship must be ${listOf(CODE_EVIDENCE_RELATIONSHIPS)}`,
      );
    }
    return {
      artifactId: rawArtifactId,
      relationship: relationship as CodeEvidenceRelationship,
    };
  });
  return [
    ...new Map(
      normalized.map((evidence) => [`${evidence.artifactId}:${evidence.relationship}`, evidence]),
    ).values(),
  ];
}

function episodeInput(value: string): RecordEpisodeInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CliUsageError("Episode stdin must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError("Episode stdin must be a JSON object");
  }
  return parsed as RecordEpisodeInput;
}

function optionInteger(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new CliUsageError(`${name} must be an integer`);
  return parsed;
}

/** An option given at most once; a repeat is refused rather than resolved to one value. */
function singleOption(values: readonly string[] | undefined, name: string): string | undefined {
  if (values !== undefined && values.length > 1)
    throw new CliUsageError(`${name} may be given once`);
  return values?.[0];
}

function optionNumber(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = value.trim() ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new CliUsageError(`${name} must be a number`);
  return parsed;
}

function optionScope(value: string | undefined): MemoryScope | undefined {
  if (value === undefined) return undefined;
  const scope = LORE_CONTRACT.vocabularies.memoryScopes.find((candidate) => candidate === value);
  if (scope) return scope;
  throw new CliUsageError(
    `--scope must be ${LORE_CONTRACT.vocabularies.memoryScopes.join(" or ")}`,
  );
}

/**
 * A one-line `--title` or `--gloss`, checked against its published bound; the server
 * trims it, so the bound applies to the trimmed text.
 */
function optionLine(
  value: string | undefined,
  name: "title" | "gloss",
  maximum: number,
): string | undefined {
  if (value === undefined) return undefined;
  const line = value.trim();
  if (!line) throw new CliUsageError(`--${name} must not be blank`);
  if (Array.from(line).length > maximum) {
    throw new CliUsageError(`--${name} may contain at most ${maximum} characters`);
  }
  return value;
}

/**
 * An update's title or gloss change: `--title TEXT` sets it, `--no-title` removes it
 * (null), and `--gloss` and `--no-gloss` do the same for the gloss.
 */
function optionLineChange(
  value: string | undefined,
  remove: boolean | undefined,
  name: "title" | "gloss",
  maximum: number,
): string | null | undefined {
  if (!remove) return optionLine(value, name, maximum);
  if (value !== undefined) throw new CliUsageError(`--${name} and --no-${name} cannot be combined`);
  return null;
}

/** RFC 3339 date-time with an offset; the server checks the calendar and range. */
const RFC_3339_DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * An `--occurred-at` time, or for an update `--no-occurred-at` to remove it (null):
 * when the event a Memory records happened, not when it is written.
 */
function optionOccurredAt(
  value: string | undefined,
  remove: boolean | undefined = false,
): string | null | undefined {
  if (remove) {
    if (value !== undefined) {
      throw new CliUsageError("--occurred-at and --no-occurred-at cannot be combined");
    }
    return null;
  }
  if (value === undefined) return undefined;
  if (!RFC_3339_DATE_TIME.test(value)) {
    throw new CliUsageError(
      "--occurred-at must be an RFC 3339 date-time with an offset, such as 2023-05-26T10:00:00Z",
    );
  }
  return value;
}

function optionMetadata(value: string | undefined): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new CliUsageError("--metadata must be valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError("--metadata must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function scopedClient(
  client: LoreClient,
  workspaceId: string | undefined,
): ReturnType<LoreClient["workspace"]> {
  if (!workspaceId) {
    throw new CliUsageError("A Workspace is required; pass --workspace or set LORE_WORKSPACE_ID");
  }
  return client.workspace(workspaceId);
}

export async function runLoreCli(
  args: readonly string[],
  options: RunLoreCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo();
  try {
    if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) {
      io.stdout(`${LORE_CLI_VERSION}\n`);
      return 0;
    }
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        "allow-insecure": { type: "boolean" },
        client: { type: "string", multiple: true },
        "no-browser": { type: "boolean" },
        gloss: { type: "string" },
        content: { type: "string" },
        commit: { type: "string" },
        "code-evidence": { type: "string", multiple: true },
        cursor: { type: "string" },
        direction: { type: "string" },
        evidence: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
        kind: { type: "string", multiple: true },
        "idempotency-key": { type: "string" },
        limit: { type: "string" },
        "max-characters": { type: "string" },
        metadata: { type: "string" },
        "no-gloss": { type: "boolean" },
        "no-occurred-at": { type: "boolean" },
        "no-title": { type: "boolean" },
        offset: { type: "string" },
        "observation-evidence": { type: "string", multiple: true },
        "occurred-at": { type: "string" },
        pretty: { type: "boolean" },
        path: { type: "string" },
        repository: { type: "string" },
        scope: { type: "string" },
        stdin: { type: "boolean" },
        symbol: { type: "string" },
        title: { type: "string" },
        translation: { type: "string", multiple: true },
        url: { type: "string" },
        version: { type: "string", short: "v" },
        weight: { type: "string" },
        workspace: { type: "string", short: "w" },
      },
    });
    if (parsed.values.help) {
      io.stdout(HELP);
      return 0;
    }
    if (parsed.positionals.length === 0 && parsed.values.version === undefined) {
      io.stdout(HELP);
      return 0;
    }

    const environment = options.environment ?? process.env;
    const configuration = loreConfigurationFromEnvironment(environment);
    const clientOptions: LoreClientOptions = {
      ...configuration.client,
      baseUrl: parsed.values.url ?? configuration.client.baseUrl,
      allowInsecure: parsed.values["allow-insecure"] === true || configuration.client.allowInsecure,
      fetch: options.fetch,
    };
    let workspaceId = parsed.values.workspace ?? configuration.workspaceId;
    const [group, action] = parsed.positionals;
    const pretty = parsed.values.pretty === true;
    if (group === "login" || group === "logout" || group === "mcp-headers") {
      exactPositionals(parsed.positionals, 1, group);
      allowedOptions(parsed.values, group === "login" ? ["client", "no-browser"] : []);
      if (parsed.values.workspace !== undefined) {
        throw new CliUsageError("Select the workspace in the browser.");
      }
      if (group === "login") {
        await login(
          clientOptions,
          parsed.values.client,
          parsed.values["no-browser"] === true,
          (text) => io.stderr(text),
        );
      } else if (group === "logout") {
        await removeLogin(clientOptions.baseUrl);
        io.stderr(
          "Lore cleared the local login. Client settings remain. Revoke server access in Agents.\n",
        );
      } else {
        output(
          io,
          await mcpHeaders(parsed.values.url, environment.CLAUDE_CODE_MCP_SERVER_URL),
          false,
        );
      }
      return 0;
    }
    if (
      !clientOptions.auth &&
      options.readLogin &&
      group !== "workspace" &&
      group !== "readiness"
    ) {
      const stored = await options.readLogin(String(clientOptions.baseUrl));
      if (stored) {
        clientOptions.auth = { type: "agent", token: stored.token };
        workspaceId ??= stored.workspaceId;
      }
    }
    const client = new LoreClient(clientOptions);

    if (group === "workspace" && action === "list") {
      exactPositionals(parsed.positionals, 2, "workspace list");
      allowedOptions(parsed.values, []);
      output(io, await client.listWorkspaces(), pretty);
      return 0;
    }
    if (group === "workspace" && action === "create") {
      exactPositionals(parsed.positionals, 3, "workspace create <name>");
      allowedOptions(parsed.values, []);
      output(
        io,
        await client.createWorkspace(requiredPosition(parsed.positionals, 2, "name")),
        pretty,
      );
      return 0;
    }
    if (group === "readiness" && action === undefined) {
      exactPositionals(parsed.positionals, 1, "readiness");
      allowedOptions(parsed.values, []);
      output(io, await client.readiness(), pretty);
      return 0;
    }

    const workspace = scopedClient(client, workspaceId);
    if (group === "capabilities" && action === undefined) {
      exactPositionals(parsed.positionals, 1, "capabilities");
      allowedOptions(parsed.values, []);
      output(io, await workspace.capabilities(), pretty);
      return 0;
    }
    if (group === "code" && action === "dependencies") {
      exactPositionals(
        parsed.positionals,
        3,
        "code dependencies callers|callees --repository KEY --commit OID (--symbol SYMBOL|--path PATH)",
      );
      allowedOptions(parsed.values, ["commit", "limit", "path", "repository", "symbol"]);
      const direction = LORE_CONTRACT.vocabularies.codeDependencyDirections.find(
        (candidate) => candidate === parsed.positionals[2],
      );
      if (!direction) {
        throw new CliUsageError(
          `Code Dependency direction must be ${LORE_CONTRACT.vocabularies.codeDependencyDirections.join(" or ")}`,
        );
      }
      const repositoryKey = parsed.values.repository?.trim();
      const commitOid = parsed.values.commit?.trim();
      if (!repositoryKey) throw new CliUsageError("--repository is required");
      if (!commitOid) throw new CliUsageError("--commit is required");
      if ((parsed.values.symbol === undefined) === (parsed.values.path === undefined)) {
        throw new CliUsageError("Provide exactly one of --symbol or --path");
      }
      output(
        io,
        await workspace.queryCodeDependencies({
          repositoryKey,
          commitOid,
          direction,
          limit: optionInteger(parsed.values.limit, "--limit"),
          ...(parsed.values.symbol !== undefined
            ? { symbol: parsed.values.symbol }
            : { path: parsed.values.path }),
        }),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "search") {
      const fromStdin = parsed.values.stdin === true;
      exactPositionals(parsed.positionals, fromStdin ? 2 : 3, "episode search <query>|--stdin");
      allowedOptions(parsed.values, ["limit", "scope", "metadata", "stdin", "translation"]);
      output(
        io,
        await workspace.searchEpisodeEvidence({
          query: fromStdin
            ? await stdinValue(io, LORE_CONTRACT.limits.memorySearchQueryLength, "query")
            : requiredPosition(parsed.positionals, 2, "query"),
          translations: parsed.values.translation,
          limit: optionInteger(parsed.values.limit, "--limit"),
          scope: optionScope(parsed.values.scope),
          metadata: optionMetadata(parsed.values.metadata),
        }),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "index") {
      exactPositionals(parsed.positionals, 3, "episode index <episode-id>");
      allowedOptions(parsed.values, []);
      output(
        io,
        await workspace.indexEpisodeEvidence(requiredPosition(parsed.positionals, 2, "episode id")),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "list") {
      exactPositionals(parsed.positionals, 2, "episode list");
      allowedOptions(parsed.values, ["cursor", "kind", "limit", "scope"]);
      const kind = singleOption(parsed.values.kind, "--kind");
      if (kind !== undefined && !isEpisodeKind(kind)) {
        throw new CliUsageError(`--kind must be ${listOf(EPISODE_KINDS)}`);
      }
      output(
        io,
        await workspace.listEpisodes({
          cursor: parsed.values.cursor,
          kind,
          limit: optionInteger(parsed.values.limit, "--limit"),
          scope: optionScope(parsed.values.scope),
        }),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "record") {
      exactPositionals(parsed.positionals, 2, "episode record --stdin");
      allowedOptions(parsed.values, ["idempotency-key", "stdin"]);
      if (parsed.values.stdin !== true) {
        throw new CliUsageError("episode record requires --stdin");
      }
      output(
        io,
        await workspace.recordEpisode(
          episodeInput(await stdinValue(io, 2_500_000, "Episode JSON")),
          { idempotencyKey: parsed.values["idempotency-key"] },
        ),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "get") {
      exactPositionals(parsed.positionals, 3, "episode get <episode-id>");
      allowedOptions(parsed.values, []);
      output(
        io,
        await workspace.getEpisode(requiredPosition(parsed.positionals, 2, "episode id")),
        pretty,
      );
      return 0;
    }
    if (group === "episode" && action === "forget") {
      exactPositionals(parsed.positionals, 3, "episode forget <episode-id>");
      allowedOptions(parsed.values, ["idempotency-key"]);
      await workspace.forgetEpisode(requiredPosition(parsed.positionals, 2, "episode id"), {
        idempotencyKey: parsed.values["idempotency-key"],
      });
      output(io, { deleted: true }, pretty);
      return 0;
    }
    if (group === "memory" && action === "list") {
      exactPositionals(parsed.positionals, 2, "memory list");
      allowedOptions(parsed.values, ["cursor", "limit", "metadata", "offset", "scope"]);
      output(
        io,
        await workspace.listMemories({
          cursor: parsed.values.cursor,
          limit: optionInteger(parsed.values.limit, "--limit"),
          offset: optionInteger(parsed.values.offset, "--offset"),
          scope: optionScope(parsed.values.scope),
          metadata: optionMetadata(parsed.values.metadata),
        }),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "search") {
      const fromStdin = parsed.values.stdin === true;
      exactPositionals(parsed.positionals, fromStdin ? 2 : 3, "memory search <query>|--stdin");
      allowedOptions(parsed.values, ["limit", "metadata", "scope", "stdin", "translation"]);
      output(
        io,
        await workspace.searchMemories({
          query: fromStdin
            ? await stdinValue(io, LORE_CONTRACT.limits.memorySearchQueryLength, "query")
            : requiredPosition(parsed.positionals, 2, "query"),
          translations: parsed.values.translation,
          limit: optionInteger(parsed.values.limit, "--limit"),
          scope: optionScope(parsed.values.scope),
          metadata: optionMetadata(parsed.values.metadata),
        }),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "remember") {
      const fromStdin = parsed.values.stdin === true;
      exactPositionals(parsed.positionals, fromStdin ? 2 : 3, "memory remember <content>|--stdin");
      allowedOptions(parsed.values, [
        "gloss",
        "idempotency-key",
        "metadata",
        "occurred-at",
        "scope",
        "stdin",
        "title",
      ]);
      output(
        io,
        await workspace.remember(
          {
            content: fromStdin
              ? await memoryContentFromStdin(io)
              : memoryContentValue(requiredPosition(parsed.positionals, 2, "content")),
            scope: optionScope(parsed.values.scope),
            title: optionLine(parsed.values.title, "title", MAX_MEMORY_TITLE_CHARACTERS),
            gloss: optionLine(parsed.values.gloss, "gloss", MAX_MEMORY_GLOSS_CHARACTERS),
            occurredAt: optionOccurredAt(parsed.values["occurred-at"]),
            metadata: optionMetadata(parsed.values.metadata),
          },
          { idempotencyKey: parsed.values["idempotency-key"] },
        ),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "propose") {
      const mode = parsed.positionals[2];
      const fromStdin = parsed.values.stdin === true;
      if (parsed.values.stdin && parsed.values.content !== undefined) {
        throw new CliUsageError("--stdin and --content cannot be combined");
      }
      let proposal: CreateMemoryProposalInput;
      if (mode === "create") {
        exactPositionals(
          parsed.positionals,
          fromStdin ? 3 : 4,
          "memory propose create <content>|--stdin",
        );
        allowedOptions(parsed.values, [
          "evidence",
          "code-evidence",
          "gloss",
          "idempotency-key",
          "metadata",
          "observation-evidence",
          "occurred-at",
          "scope",
          "stdin",
          "title",
        ]);
        proposal = {
          kind: "create",
          content: fromStdin
            ? await memoryContentFromStdin(io)
            : memoryContentValue(requiredPosition(parsed.positionals, 3, "content")),
          scope: optionScope(parsed.values.scope),
          title: optionLine(parsed.values.title, "title", MAX_MEMORY_TITLE_CHARACTERS),
          gloss: optionLine(parsed.values.gloss, "gloss", MAX_MEMORY_GLOSS_CHARACTERS),
          occurredAt: optionOccurredAt(parsed.values["occurred-at"]),
          metadata: optionMetadata(parsed.values.metadata),
          evidenceMemoryIds: optionEvidence(parsed.values.evidence),
          evidenceObservationIds: optionEvidence(
            parsed.values["observation-evidence"],
            "--observation-evidence",
          ),
          codeEvidence: optionCodeEvidence(parsed.values["code-evidence"]),
        };
      } else if (mode === "update") {
        exactPositionals(parsed.positionals, 4, "memory propose update <memory-id> --version N");
        allowedOptions(parsed.values, [
          "content",
          "code-evidence",
          "evidence",
          "idempotency-key",
          "metadata",
          "no-gloss",
          "no-occurred-at",
          "no-title",
          "observation-evidence",
          "occurred-at",
          "scope",
          "stdin",
          "title",
          "gloss",
          "version",
        ]);
        const expectedVersion = optionInteger(parsed.values.version, "--version");
        if (expectedVersion === undefined) {
          throw new CliUsageError("memory propose update requires --version");
        }
        const updateBase = {
          kind: "update" as const,
          targetMemoryId: requiredPosition(parsed.positionals, 3, "memory id"),
          expectedVersion,
          evidenceMemoryIds: optionEvidence(parsed.values.evidence),
          evidenceObservationIds: optionEvidence(
            parsed.values["observation-evidence"],
            "--observation-evidence",
          ),
          codeEvidence: optionCodeEvidence(parsed.values["code-evidence"]),
        };
        const content = fromStdin
          ? await memoryContentFromStdin(io)
          : parsed.values.content === undefined
            ? undefined
            : memoryContentValue(parsed.values.content);
        const scope = optionScope(parsed.values.scope);
        const title = optionLineChange(
          parsed.values.title,
          parsed.values["no-title"],
          "title",
          MAX_MEMORY_TITLE_CHARACTERS,
        );
        const gloss = optionLineChange(
          parsed.values.gloss,
          parsed.values["no-gloss"],
          "gloss",
          MAX_MEMORY_GLOSS_CHARACTERS,
        );
        const occurredAt = optionOccurredAt(
          parsed.values["occurred-at"],
          parsed.values["no-occurred-at"],
        );
        const proposalMetadata = optionMetadata(parsed.values.metadata);
        const rest = { title, gloss, occurredAt, metadata: proposalMetadata };
        if (content !== undefined) {
          proposal = { ...updateBase, ...rest, content, scope };
        } else if (scope !== undefined) {
          proposal = { ...updateBase, ...rest, scope };
        } else if (title !== undefined) {
          proposal = { ...updateBase, ...rest, title };
        } else if (gloss !== undefined) {
          proposal = { ...updateBase, ...rest, gloss };
        } else if (occurredAt !== undefined) {
          proposal = { ...updateBase, ...rest, occurredAt };
        } else if (proposalMetadata !== undefined) {
          proposal = { ...updateBase, metadata: proposalMetadata };
        } else {
          throw new CliUsageError(
            "memory propose update requires --content, --scope, --title, --no-title, --gloss, --no-gloss, --occurred-at, --no-occurred-at, or --metadata",
          );
        }
      } else {
        throw new CliUsageError(
          "Usage: lore memory propose create <content>|--stdin, or memory propose update <memory-id> --version N",
        );
      }
      if (
        (proposal.evidenceMemoryIds?.length ?? 0) +
          (proposal.evidenceObservationIds?.length ?? 0) +
          (proposal.codeEvidence?.length ?? 0) >
        MAX_PROPOSAL_EVIDENCE
      ) {
        throw new CliUsageError(
          `Proposal evidence may contain at most ${MAX_PROPOSAL_EVIDENCE} total items`,
        );
      }
      output(
        io,
        await workspace.proposeMemory(proposal, {
          idempotencyKey: parsed.values["idempotency-key"],
        }),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "get") {
      exactPositionals(parsed.positionals, 3, "memory get <memory-id>");
      allowedOptions(parsed.values, []);
      output(
        io,
        await workspace.getMemory(requiredPosition(parsed.positionals, 2, "memory id")),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "update") {
      exactPositionals(parsed.positionals, 3, "memory update <memory-id> --version N");
      allowedOptions(parsed.values, [
        "content",
        "gloss",
        "idempotency-key",
        "metadata",
        "no-gloss",
        "no-occurred-at",
        "no-title",
        "occurred-at",
        "scope",
        "stdin",
        "title",
        "version",
      ]);
      if (parsed.values.stdin && parsed.values.content !== undefined) {
        throw new CliUsageError("--stdin and --content cannot be combined");
      }
      const update: UpdateMemoryInput = {
        content: parsed.values.stdin
          ? await memoryContentFromStdin(io)
          : parsed.values.content === undefined
            ? undefined
            : memoryContentValue(parsed.values.content),
        scope: optionScope(parsed.values.scope),
        title: optionLineChange(
          parsed.values.title,
          parsed.values["no-title"],
          "title",
          MAX_MEMORY_TITLE_CHARACTERS,
        ),
        gloss: optionLineChange(
          parsed.values.gloss,
          parsed.values["no-gloss"],
          "gloss",
          MAX_MEMORY_GLOSS_CHARACTERS,
        ),
        occurredAt: optionOccurredAt(parsed.values["occurred-at"], parsed.values["no-occurred-at"]),
        metadata: optionMetadata(parsed.values.metadata),
      };
      if (Object.values(update).every((value) => value === undefined)) {
        throw new CliUsageError(
          "memory update requires --content, --scope, --title, --no-title, --gloss, --no-gloss, --occurred-at, --no-occurred-at, or --metadata",
        );
      }
      const expectedVersion = optionInteger(parsed.values.version, "--version");
      if (expectedVersion === undefined) {
        throw new CliUsageError("memory update requires --version");
      }
      output(
        io,
        await workspace.updateMemory(requiredPosition(parsed.positionals, 2, "memory id"), update, {
          expectedVersion,
          idempotencyKey: parsed.values["idempotency-key"],
        }),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "forget") {
      exactPositionals(parsed.positionals, 3, "memory forget <memory-id> --version N");
      allowedOptions(parsed.values, ["idempotency-key", "version"]);
      const expectedVersion = optionInteger(parsed.values.version, "--version");
      if (expectedVersion === undefined) {
        throw new CliUsageError("memory forget requires --version");
      }
      await workspace.forgetMemory(requiredPosition(parsed.positionals, 2, "memory id"), {
        expectedVersion,
        idempotencyKey: parsed.values["idempotency-key"],
      });
      output(io, { deleted: true }, pretty);
      return 0;
    }

    if (group === "memory" && action === "links") {
      exactPositionals(parsed.positionals, 3, "memory links <memory-id>");
      allowedOptions(parsed.values, ["cursor", "direction", "limit"]);
      const directions = LORE_CONTRACT.vocabularies.memoryLinkDirections;
      const direction = directions.find((candidate) => candidate === parsed.values.direction);
      if (parsed.values.direction !== undefined && direction === undefined) {
        throw new CliUsageError(`--direction must be ${directions.join(" or ")}`);
      }
      output(
        io,
        await workspace.listMemoryLinks({
          memoryId: requiredPosition(parsed.positionals, 2, "memory id"),
          ...(direction === undefined ? {} : { direction }),
          limit: optionInteger(parsed.values.limit, "--limit"),
          cursor: parsed.values.cursor,
        }),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && (action === "link" || action === "unlink")) {
      exactPositionals(
        parsed.positionals,
        4,
        `memory ${action} <source-memory-id> <target-memory-id>`,
      );
      allowedOptions(parsed.values, action === "link" ? ["kind", "metadata", "weight"] : ["kind"]);
      // The kind is part of the Link's identity and is sent exactly as given.
      const kind = singleOption(parsed.values.kind, "--kind");
      const key = {
        sourceMemoryId: requiredPosition(parsed.positionals, 2, "source memory id"),
        targetMemoryId: requiredPosition(parsed.positionals, 3, "target memory id"),
        ...(kind === undefined ? {} : { kind }),
      };
      if (action === "link") {
        const weight = optionNumber(parsed.values.weight, "--weight");
        const linkMetadata = optionMetadata(parsed.values.metadata);
        output(
          io,
          await workspace.linkMemories({
            ...key,
            ...(weight === undefined ? {} : { weight }),
            ...(linkMetadata === undefined ? {} : { metadata: linkMetadata }),
          }),
          pretty,
        );
      } else {
        await workspace.unlinkMemories(key);
        output(io, { deleted: true }, pretty);
      }
      return 0;
    }

    if (group === "memory" && (action === "cite" || action === "uncite")) {
      exactPositionals(parsed.positionals, 4, `memory ${action} <memory-id> <observation-id>`);
      allowedOptions(parsed.values, []);
      const key = {
        memoryId: requiredPosition(parsed.positionals, 2, "memory id"),
        observationId: requiredPosition(parsed.positionals, 3, "observation id"),
      };
      if (action === "cite") {
        output(io, await workspace.citeMemoryObservationEvidence(key), pretty);
      } else {
        await workspace.removeMemoryObservationEvidence(key);
        output(io, { deleted: true }, pretty);
      }
      return 0;
    }
    if (group === "memory" && action === "evidence") {
      exactPositionals(parsed.positionals, 3, "memory evidence <memory-id>");
      allowedOptions(parsed.values, []);
      output(
        io,
        await workspace.listMemoryObservationEvidence(
          requiredPosition(parsed.positionals, 2, "memory id"),
        ),
        pretty,
      );
      return 0;
    }
    if (group === "memory" && action === "sources") {
      if (parsed.positionals.length < 3) {
        throw new CliUsageError("Usage: memory sources <memory-id>... [--max-characters N]");
      }
      allowedOptions(parsed.values, ["max-characters"]);
      const maximumCharacters = optionInteger(parsed.values["max-characters"], "--max-characters");
      output(
        io,
        await workspace.readMemorySources({
          memoryIds: parsed.positionals.slice(2),
          ...(maximumCharacters === undefined ? {} : { maximumCharacters }),
        }),
        pretty,
      );
      return 0;
    }

    throw new CliUsageError(`Unknown command: ${parsed.positionals.join(" ")}`);
  } catch (error) {
    if (error instanceof LoreApiError) {
      io.stderr(`lore: ${error.code} (${error.status}): ${error.message}\n`);
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`lore: ${message}\n`);
    return 2;
  }
}

export { HELP as LORE_CLI_HELP };
