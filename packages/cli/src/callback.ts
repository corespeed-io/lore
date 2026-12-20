import { randomInt, randomUUID } from "node:crypto";
import { AGENT_TOKEN_PATTERN, UUID_PATTERN } from "@corespeed/lore-sdk";
import type { LoginClient } from "./clients.js";
import type { LoginCredential } from "./credentials.js";

function relay(origin: string, state: string): Response {
  const nonce = randomUUID();
  const html = `<!doctype html><meta charset="utf-8"><title>Connect Lore</title>
<p>Keep this window open while Lore connects.</p>
<script nonce="${nonce}">
const origin = ${JSON.stringify(origin).replaceAll("<", "\\u003c")};
const state = ${JSON.stringify(state)};
const page = window.opener;
function reply(type) { page.postMessage({type, state}, origin); }
async function receive(event) {
  if (event.source !== page || event.origin !== origin ||
      event.data?.state !== state || event.data.type !== "lore-credential") return;
  window.removeEventListener("message", receive);
  try {
    const response = await fetch(location.pathname, {
      method: "POST", redirect: "error", credentials: "omit",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({workspaceId: event.data.workspaceId, token: event.data.token})
    });
    reply(response.ok ? "lore-saved" : "lore-error");
  } catch { reply("lore-error"); }
}
if (page) {
  window.addEventListener("message", receive);
  reply("lore-ready");
}
</script>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function startLogin(
  origin: string,
  clients: LoginClient[],
  save: (record: LoginCredential) => Promise<void>,
) {
  const state = randomUUID();
  const code = String(randomInt(100000, 1000000));
  let finish!: () => void;
  let fail!: (reason: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  let claimed = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 4096,
    async fetch(request, listener) {
      const host = `127.0.0.1:${listener.port}`;
      const url = new URL(request.url);
      if (request.headers.get("host") !== host || url.search || claimed) {
        return new Response(null, { status: 403 });
      }
      if (request.method === "GET" && url.pathname === `/${state}/cancel`) {
        claimed = true;
        fail(new Error("Login canceled."));
        return new Response("Login canceled. You can close this tab.");
      }
      if (url.pathname !== `/${state}`) return new Response(null, { status: 404 });
      if (request.method === "GET") return relay(origin, state);
      if (
        request.method !== "POST" ||
        request.headers.get("origin") !== `http://${host}` ||
        request.headers.get("content-type") !== "application/json"
      ) {
        return new Response(null, { status: 403 });
      }
      const data: unknown = await request.json().catch(() => null);
      if (
        !data ||
        typeof data !== "object" ||
        !("workspaceId" in data) ||
        typeof data.workspaceId !== "string" ||
        !UUID_PATTERN.test(data.workspaceId) ||
        !("token" in data) ||
        typeof data.token !== "string" ||
        !AGENT_TOKEN_PATTERN.test(data.token)
      )
        return new Response(null, { status: 400 });
      if (claimed) return new Response(null, { status: 409 });
      claimed = true;
      clearTimeout(timer);
      try {
        await save({ baseUrl: origin, workspaceId: data.workspaceId, token: data.token });
        finish();
        return new Response(null, { status: 204 });
      } catch {
        fail(
          new Error(
            "Cannot verify or save the Lore login. Check the server and system credential store.",
          ),
        );
        return new Response(null, { status: 500 });
      }
    },
  });
  const timer = setTimeout(() => {
    claimed = true;
    fail(new Error("Login expired. Run lore login again."));
  }, 5 * 60_000);
  const url = new URL("/cli-login", origin);
  url.hash = new URLSearchParams({
    port: String(server.port),
    state,
    code,
    clients: clients.join(","),
  }).toString();
  return {
    code,
    url: url.href,
    done: done.finally(() => {
      clearTimeout(timer);
      void server.stop(false);
    }),
  };
}
