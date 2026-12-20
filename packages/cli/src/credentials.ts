import { createHash } from "node:crypto";
import { AGENT_TOKEN_PATTERN, normalizedBaseUrl, UUID_PATTERN } from "@corespeed/lore-sdk";
import { secrets } from "bun";

export interface LoginCredential {
  baseUrl: string;
  workspaceId: string;
  token: string;
}

function key(baseUrl: string) {
  return {
    service: "io.corespeed.lore.cli",
    name: createHash("sha256").update(baseUrl).digest("hex"),
  };
}

function credential(baseUrl: string, value: unknown): LoginCredential {
  if (
    !value ||
    typeof value !== "object" ||
    !("baseUrl" in value) ||
    value.baseUrl !== baseUrl ||
    !("workspaceId" in value) ||
    typeof value.workspaceId !== "string" ||
    !UUID_PATTERN.test(value.workspaceId) ||
    !("token" in value) ||
    typeof value.token !== "string" ||
    !AGENT_TOKEN_PATTERN.test(value.token)
  ) {
    throw new Error("Invalid Lore credential");
  }
  return { baseUrl, workspaceId: value.workspaceId, token: value.token };
}

export async function saveLogin(login: LoginCredential): Promise<void> {
  const baseUrl = normalizedBaseUrl(login.baseUrl).href;
  const record = credential(baseUrl, { ...login, baseUrl });
  const entry = key(baseUrl);
  if ((await secrets.get(entry)) !== null) throw new Error("This Lore server already has a login");
  try {
    await secrets.set({ ...entry, value: JSON.stringify(record) });
  } catch {
    throw new Error("Cannot save the Lore login. Check your system credential store.");
  }
}

export async function removeLogin(url: string | URL): Promise<void> {
  await secrets.delete(key(normalizedBaseUrl(url).href));
}

export async function readLogin(url: string): Promise<LoginCredential | null> {
  const baseUrl = normalizedBaseUrl(url).href;
  const stored = await secrets.get(key(baseUrl));
  if (stored === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    throw new Error("Cannot read the stored Lore credential");
  }
  return credential(baseUrl, parsed);
}
