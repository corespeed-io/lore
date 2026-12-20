import { constants } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { normalizedBaseUrl } from "@corespeed/lore-sdk";

export type LoginClient = "codex" | "claude";

function helperArgument(value: string): string {
  if (process.platform !== "win32") return Bun.$.escape(value);
  if (/[%!"^\r\n$]/.test(value)) throw new Error("The MCP helper cannot use this Windows path.");
  return `"${value}"`;
}

function existingServer(config: object, section: string, expected: object): boolean {
  const servers: unknown = Reflect.get(config, section);
  if (!servers || typeof servers !== "object" || !Object.hasOwn(servers, "lore")) return false;
  if (!isDeepStrictEqual(Reflect.get(servers, "lore"), expected)) {
    throw new Error("The client already has a different Lore server. Its settings did not change.");
  }
  return true;
}

async function configureCodex(url: string, helper: string) {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  if (!isAbsolute(home)) throw new Error("CODEX_HOME must be an absolute path.");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = await open(
    join(home, "config.toml"),
    constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const current = await file.readFile("utf8");
    const server = { url, http_headers_helper: helper };
    const extra = `\n${Bun.TOML.stringify({ mcp_servers: { lore: server } })}`;
    if (existingServer(parseConfig(current), "mcp_servers", server)) return;
    parseConfig(current + extra);
    await file.appendFile(extra);
  } finally {
    await file.close();
  }
}

function parseConfig(text: string): object {
  try {
    return Bun.TOML.parse(text);
  } catch {
    throw new Error("Codex config.toml cannot accept the Lore section. Check its TOML syntax.");
  }
}

async function configureClaude(url: string, helper: string) {
  const home = process.env.CLAUDE_CONFIG_DIR || homedir();
  if (!isAbsolute(home)) throw new Error("CLAUDE_CONFIG_DIR must be an absolute path.");
  const server = { type: "http", url, headersHelper: helper };
  const config = join(home, ".claude.json");
  let current: unknown;
  try {
    current = JSON.parse(await readFile(config, "utf8"));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw new Error("Cannot read the Claude Code user configuration.");
    }
    current = {};
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("Invalid Claude Code user configuration.");
  }
  if (existingServer(current, "mcpServers", server)) return;
  const cli = Bun.which(process.platform === "win32" ? "claude.exe" : "claude");
  if (!cli) throw new Error("Install Claude Code before you add Lore.");
  const result = Bun.spawnSync(
    [cli, "mcp", "add-json", "--scope", "user", "lore", JSON.stringify(server)],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  if (!result.success)
    throw new Error("Claude Code could not add Lore. Check the user MCP settings.");
}

export async function configureClient(client: LoginClient, baseUrl: string): Promise<void> {
  if (
    !/^https?:\/\/[a-zA-Z0-9.:[\]_-]+$/.test(baseUrl) ||
    normalizedBaseUrl(baseUrl).origin !== baseUrl
  ) {
    throw new Error("The Lore server must use an HTTP or HTTPS origin.");
  }
  const bin = fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "./bin.ts" : "./bin.js", import.meta.url),
  );
  const helper = `${helperArgument(process.execPath)} --no-env-file ${helperArgument(bin)} mcp-headers --url ${helperArgument(baseUrl)}`;
  const url = `${baseUrl}/api/v1/mcp`;
  if (client === "codex") return configureCodex(url, helper);
  return configureClaude(url, helper);
}
