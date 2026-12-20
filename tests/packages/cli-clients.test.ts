import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureClient } from "../../packages/cli/src/clients.js";

const origin = "https://lore.example.test";
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "lore-clients-"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

test("Codex keeps the other settings and uses one helper for the selected server", async () => {
  const config = join(home, "config.toml");
  const before = 'model = "example"\n# keep this\n[mcp_servers.other]\ncommand = "other"';
  await writeFile(config, before, { mode: 0o600 });
  await configureClient("codex", origin);
  const text = await readFile(config, "utf8");
  expect(text.startsWith(before)).toBe(true);
  expect(Bun.TOML.parse(text)).toMatchObject({
    mcp_servers: {
      lore: {
        url: `${origin}/api/v1/mcp`,
        http_headers_helper: expect.stringContaining("mcp-headers --url "),
      },
    },
  });
  await configureClient("codex", origin);
  await expect(configureClient("codex", "https://another.test")).rejects.toThrow("different Lore");
  expect(await readFile(config, "utf8")).toBe(text);
});

test("Codex creates a private config and refuses URLs with shell syntax", async () => {
  await expect(configureClient("codex", "https://$(hostname).example.test")).rejects.toThrow(
    "origin",
  );
  await configureClient("codex", origin);
  if (process.platform !== "win32") {
    expect((await stat(join(home, "config.toml"))).mode & 0o777).toBe(0o600);
  }
});

test("Claude Code keeps an existing Lore server", async () => {
  const config = join(home, ".claude.json");
  const before = JSON.stringify({ mcpServers: { lore: { command: "lore-mcp" } } });
  await writeFile(config, before);
  await expect(configureClient("claude", origin)).rejects.toThrow("different Lore");
  expect(await readFile(config, "utf8")).toBe(before);
});
