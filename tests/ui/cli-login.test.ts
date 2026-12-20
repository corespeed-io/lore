import { expect, test } from "vitest";
import { cliLoginReply, parseCliLogin } from "@/shell/cli-login";

const state = "67138a9a-4a5c-4df8-a0e9-b65d1429155b";
const hash = `#port=1024&state=${state}&code=018620&clients=`;

test("CLI login accepts known apps and builds only loopback URLs", () => {
  expect(parseCliLogin(hash)).toMatchObject({
    url: `http://127.0.0.1:1024/${state}`,
    code: "018620",
    apps: [],
  });
  expect(parseCliLogin(`${hash}codex%2Cclaude`)?.apps).toEqual(["Codex", "Claude Code"]);
  for (const invalid of [
    hash.replace("1024", "1023"),
    hash.replace("1024", "65536"),
    hash.replace("1024", "1234@other.example"),
    hash.replace(state, "../cancel"),
    hash.replace("018620", "18620"),
    `${hash}browser`,
    `${hash}&port=1234`,
    `${hash}&callback=https://other.example`,
  ]) {
    expect(parseCliLogin(invalid)).toBeNull();
  }
});

test("CLI login checks the sender, origin and state on each reply", () => {
  const request = parseCliLogin(hash);
  if (!request) throw new Error("Invalid test link");
  const { port1, port2 } = new MessageChannel();
  const event = {
    source: port1,
    origin: request.origin,
    data: { state, type: "lore-ready" },
  };
  const reply = (init: MessageEventInit<unknown>) =>
    cliLoginReply(request, port1, new MessageEvent("message", init));
  expect(reply(event)).toBe("lore-ready");
  expect(reply({ ...event, source: port2 })).toBeNull();
  expect(reply({ ...event, origin: "http://127.0.0.1:1025" })).toBeNull();
  expect(reply({ ...event, data: { type: "lore-saved", state: "wrong" } })).toBeNull();
  expect(reply({ ...event, data: { type: "other", state } })).toBeNull();
  port1.close();
  port2.close();
});
