import { secrets } from "bun";
import { expect, test, vi } from "vitest";
import { readLogin, saveLogin } from "../../packages/cli/src/credentials.js";

vi.mock("bun", () => ({ secrets: { get: vi.fn(), set: vi.fn() } }));

const login = {
  baseUrl: "https://lore.example.test/Site/",
  workspaceId: "10000000-0000-4000-8000-000000000001",
  token: `lore_agent_${"a".repeat(64)}`,
};

test("a login belongs to one canonical server path and cannot replace another login", async () => {
  const entries = new Map<string, string>();
  vi.mocked(secrets.get).mockImplementation(async ({ name }) => entries.get(name) ?? null);
  vi.mocked(secrets.set).mockImplementation(async ({ name, value }) => {
    entries.set(name, value);
  });
  await saveLogin({ ...login, baseUrl: "https://LORE.example.test:443/Site" });
  expect(await readLogin(login.baseUrl)).toEqual(login);
  for (const url of [
    "https://elsewhere.example.test/Site/",
    "http://lore.example.test/Site/",
    "https://lore.example.test:8443/Site/",
    "https://lore.example.test/site/",
  ]) {
    expect(await readLogin(url)).toBeNull();
  }
  await expect(saveLogin(login)).rejects.toThrow("already has a login");
  expect(secrets.set).toHaveBeenCalledTimes(1);
});

test("invalid and misplaced entries fail without printing the credential", async () => {
  for (const stored of [
    login.token,
    JSON.stringify({ ...login, token: `${login.token}\r\n` }),
    JSON.stringify({ ...login, workspaceId: "unknown" }),
    JSON.stringify({ ...login, baseUrl: "https://elsewhere.example.test/" }),
  ]) {
    vi.mocked(secrets.get).mockResolvedValueOnce(stored);
    await expect(readLogin(login.baseUrl)).rejects.toThrow(
      /^(Cannot read the stored Lore credential|Invalid Lore credential)$/,
    );
  }
});

test("a failed write hides the credential and reports the failure", async () => {
  vi.mocked(secrets.get).mockResolvedValueOnce(null);
  vi.mocked(secrets.set).mockRejectedValueOnce(new Error(login.token));
  await expect(saveLogin(login)).rejects.toThrow(
    /^Cannot save the Lore login\. Check your system credential store\.$/,
  );
});
