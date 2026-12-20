import { fstatSync } from "node:fs";
import {
  isLoopback,
  LoreClient,
  type LoreClientOptions,
  normalizedBaseUrl,
} from "@corespeed/lore-sdk";
import { startLogin } from "./callback.js";
import { configureClient, type LoginClient } from "./clients.js";
import { type LoginCredential, readLogin, saveLogin } from "./credentials.js";

function selectedClients(names?: string[]): LoginClient[] {
  if (!names) return (["codex", "claude"] as const).filter((name) => Bun.which(name));
  if (names.length === 1 && names[0] === "none") return [];
  return Array.from(new Set(names), (name) => {
    if (name === "codex" || name === "claude") return name;
    throw new Error("Use --client codex, --client claude, or --client none.");
  });
}

export async function login(
  options: LoreClientOptions,
  names: string[] | undefined,
  manual: boolean,
  print: (text: string) => void,
) {
  const url = normalizedBaseUrl(options.baseUrl);
  if (url.pathname !== "/") throw new Error("Use a server URL without a path.");
  if (url.protocol !== "https:" && !isLoopback(url) && !options.allowInsecure) {
    throw new Error("Use HTTPS or specify --allow-insecure for a trusted network.");
  }
  const clients = selectedClients(names);
  const origin = url.origin;
  const verify = async ({ token, workspaceId }: LoginCredential) => {
    const client = new LoreClient({
      ...options,
      auth: { type: "agent", token },
      timeoutMs: Math.min(options.timeoutMs ?? 15_000, 15_000),
    });
    await client.workspace(workspaceId).capabilities();
  };
  const stored = await readLogin(origin);
  if (stored) {
    try {
      await verify(stored);
    } catch {
      throw new Error(
        "Cannot verify the saved login. Check your connection. If access expired, run lore logout and sign in again.",
      );
    }
    print("Using the saved Lore login.\n");
  } else {
    const request = startLogin(origin, clients, async (record) => {
      await verify(record);
      await saveLogin(record);
    });
    print(
      `Connect to ${origin}. Check that the browser shows ${request.code.slice(0, 3)} ${request.code.slice(3)}.\n`,
    );
    const showLink = () =>
      print(`Open this private link on this computer within five minutes.\n${request.url}\n`);
    if (manual) showLink();
    else {
      void import("open")
        .then(({ default: open }) => open(request.url))
        .catch(() => {
          print("Cannot open the browser automatically.\n");
          showLink();
        });
    }
    await request.done;
    print("Lore saved the login in your system credential store.\n");
  }
  for (const name of clients) {
    await configureClient(name, origin);
    print(`Lore is ready for ${name === "codex" ? "Codex" : "Claude Code"}.\n`);
  }
}

export async function mcpHeaders(url: string | undefined, target: string | undefined) {
  const output = fstatSync(1);
  if (!output.isFIFO() && !output.isSocket())
    throw new Error("Only use this command as an MCP header helper.");
  if (
    !url ||
    normalizedBaseUrl(url).origin !== url ||
    (target !== undefined && target !== `${url}/api/v1/mcp`)
  ) {
    throw new Error("The MCP server does not match the Lore login.");
  }
  const stored = await readLogin(url);
  if (!stored) throw new Error("Run lore login for this server first.");
  return { Authorization: `Bearer ${stored.token}`, "x-lore-workspace-id": stored.workspaceId };
}
