export function parseCliLogin(hash: string) {
  if (!hash.startsWith("#")) return null;
  const params = new URLSearchParams(hash.slice(1));
  const port = params.get("port") ?? "";
  const state = params.get("state") ?? "";
  const code = params.get("code") ?? "";
  const clients = params.get("clients");
  if (
    params.size !== 4 ||
    !/^[1-9]\d{3,4}$/.test(port) ||
    Number(port) < 1024 ||
    Number(port) > 65535 ||
    !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(state) ||
    !/^\d{6}$/.test(code) ||
    clients === null ||
    !["", "codex", "claude", "codex,claude", "claude,codex"].includes(clients)
  ) {
    return null;
  }

  const apps = clients
    ? clients.split(",").map((client) => (client === "codex" ? "Codex" : "Claude Code"))
    : [];
  const origin = `http://127.0.0.1:${port}`;
  return { origin, url: `${origin}/${state}`, state, code, apps };
}

export type CliLoginRequest = NonNullable<ReturnType<typeof parseCliLogin>>;

export function cliLoginReply(
  request: CliLoginRequest,
  popup: MessageEventSource,
  event: MessageEvent<unknown>,
) {
  const { data } = event;
  if (
    event.origin !== request.origin ||
    event.source !== popup ||
    !data ||
    typeof data !== "object" ||
    !("state" in data) ||
    data.state !== request.state ||
    !("type" in data)
  ) {
    return null;
  }
  const { type } = data;
  return type === "lore-ready" || type === "lore-saved" || type === "lore-error" ? type : null;
}
