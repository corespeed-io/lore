import { expect, test, vi } from "vitest";
import { startLogin } from "../../packages/cli/src/callback.js";

const origin = "https://lore.example.test";
const record = {
  workspaceId: "10000000-0000-4000-8000-000000000001",
  token: `lore_agent_${"a".repeat(64)}`,
};

function address(link: string) {
  const params = new URLSearchParams(new URL(link).hash.slice(1));
  return new URL(`http://127.0.0.1:${params.get("port")}/${params.get("state")}`);
}

test("the local login accepts one valid reply from its own origin", async () => {
  const save = vi.fn(async () => {});
  const request = startLogin(origin, ["codex"], save);
  const url = address(request.url);
  const post = (target: URL, from: string, body: unknown) =>
    fetch(target, {
      method: "POST",
      headers: { Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await post(new URL("/other", url), url.origin, record)).status).toBe(404);
  expect((await post(url, origin, record)).status).toBe(403);
  expect((await post(url, url.origin, {})).status).toBe(400);
  expect(save).not.toHaveBeenCalled();
  expect((await post(url, url.origin, record)).status).toBe(204);
  await request.done;
  expect(save).toHaveBeenCalledExactlyOnceWith({ baseUrl: origin, ...record });
});

test("cancel closes the login without saving a credential", async () => {
  const save = vi.fn(async () => {});
  const request = startLogin(origin, [], save);
  const canceled = expect(request.done).rejects.toThrow("Login canceled.");
  const response = await fetch(`${address(request.url)}/cancel`);
  expect(response.ok).toBe(true);
  await canceled;
  expect(save).not.toHaveBeenCalled();
});
