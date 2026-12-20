"use client";

import type { AgentGrantPermission } from "@corespeed/lore-sdk";
import Image from "next/image";
import { useEffect, useState } from "react";
import {
  createAgent,
  issueAgentCredential,
  revokeAgentCredential,
} from "@/modules/agents/browser/data";
import { useLoreWorkspaces } from "@/modules/workspaces/browser/data";
import { type CliLoginRequest, cliLoginReply, parseCliLogin } from "./cli-login";

function waitForReply(
  request: CliLoginRequest,
  popup: Window,
  expected: "lore-ready" | "lore-saved",
) {
  return new Promise<void>((resolve, reject) => {
    function finish(success: boolean) {
      window.removeEventListener("message", receive);
      window.clearTimeout(timeout);
      window.clearInterval(checkClosed);
      if (success) resolve();
      else reject(new Error("The terminal did not confirm the connection."));
    }
    function receive(event: MessageEvent<unknown>) {
      const reply = cliLoginReply(request, popup, event);
      if (reply === expected || reply === "lore-error") finish(reply === expected);
    }
    const timeout = window.setTimeout(() => finish(false), 30_000);
    const checkClosed = window.setInterval(() => {
      if (popup.closed) finish(false);
    }, 500);
    window.addEventListener("message", receive);
  });
}

export function CliLogin() {
  const [request, setRequest] = useState<CliLoginRequest | null>();
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    function loadRequest() {
      setConnected(false);
      setRequest(parseCliLogin(window.location.hash));
    }
    loadRequest();
    window.addEventListener("hashchange", loadRequest);
    return () => window.removeEventListener("hashchange", loadRequest);
  }, []);

  return (
    <main className="cli-login">
      <section className="cli-login-card view-anim" aria-labelledby="cli-login-heading">
        <Image src="/lore-mark.svg" alt="" width={40} height={40} />
        <h1 id="cli-login-heading">{connected ? "Lore connected" : "Connect Lore"}</h1>
        {connected ? (
          <p role="status">Return to your terminal.</p>
        ) : request === undefined ? (
          <p role="status">Checking the link…</p>
        ) : request === null ? (
          <p role="alert">
            This link is invalid. Run <code>lore login</code> to get a new link.
          </p>
        ) : (
          <ConnectForm
            key={request.state}
            request={request}
            onConnected={() => setConnected(true)}
          />
        )}
      </section>
    </main>
  );
}

function ConnectForm({
  request,
  onConnected,
}: {
  request: CliLoginRequest;
  onConnected: () => void;
}) {
  const { data: workspaces, error, mutate } = useLoreWorkspaces();
  const [selection, setSelection] = useState("");
  const [name, setName] = useState(() =>
    navigator.platform.startsWith("Mac") ? "My Mac" : "My computer",
  );
  const [permission, setPermission] = useState<AgentGrantPermission>("read");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState("");
  const firstWorkspaceId = workspaces?.[0]?.id;
  useEffect(() => {
    if (firstWorkspaceId) setSelection((current) => current || firstWorkspaceId);
  }, [firstWorkspaceId]);
  const selected = workspaces?.find((workspace) => workspace.id === selection);

  async function connect() {
    if (!selected || pending || !name.trim()) return;
    const popup = window.open(request.url, "_blank", "popup,width=480,height=360");
    if (!popup) {
      setFailure("Allow pop-ups for Lore. Then select Connect again.");
      return;
    }
    setFailure("");
    setPending(true);
    let credentialId: string | undefined;
    let message = "The terminal did not respond. Run lore login again.";
    try {
      await waitForReply(request, popup, "lore-ready");
      message = "Lore could not create the device. Check your workspace access.";
      const agent = await createAgent(selected.id, { name: name.trim(), permission });
      message = "Lore could not confirm a new credential. Check the device in Agents.";
      const credential = await issueAgentCredential(selected.id, agent.id);
      credentialId = credential.id;
      popup.postMessage(
        {
          type: "lore-credential",
          state: request.state,
          workspaceId: selected.id,
          token: credential.token,
        },
        request.origin,
      );
      await waitForReply(request, popup, "lore-saved");
      onConnected();
    } catch {
      if (credentialId) {
        try {
          await revokeAgentCredential(selected.id, credentialId);
          message = "The terminal did not confirm the connection. Lore revoked the credential.";
        } catch {
          message =
            "Lore could not confirm the connection or revoke access. Revoke the credential in Agents.";
        }
      }
      setFailure(message);
    } finally {
      popup.close();
      setPending(false);
    }
  }

  const cancel = (
    <button
      type="button"
      disabled={pending}
      onClick={() => window.location.replace(`${request.url}/cancel`)}
    >
      Cancel
    </button>
  );
  if (error && !workspaces) {
    return (
      <>
        <p role="alert">Lore could not load your workspaces.</p>
        <div className="cli-login-actions">
          {cancel}
          <button type="button" onClick={() => void mutate()}>
            Try again
          </button>
        </div>
      </>
    );
  }
  if (!workspaces) {
    return (
      <>
        <p role="status">Loading workspaces…</p>
        <div className="cli-login-actions">{cancel}</div>
      </>
    );
  }
  if (!workspaces.length) {
    return (
      <>
        <p>
          Create or join a workspace in Lore. Then run <code>lore login</code> again.
        </p>
        <div className="cli-login-actions">{cancel}</div>
      </>
    );
  }

  return (
    <>
      <p>
        Allow {request.apps.join(" and ") || "the Lore CLI"} to access your private and shared
        memories in this workspace.
      </p>
      <fieldset className="cli-login-fields" disabled={pending}>
        <label>
          Workspace
          <select value={selected?.id ?? ""} onChange={(event) => setSelection(event.target.value)}>
            {!selected && (
              <option value="" disabled>
                Select a workspace
              </option>
            )}
            {workspaces.map((workspace) => (
              <option key={workspace.id} value={workspace.id}>
                {workspace.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Device
          <input
            value={name}
            maxLength={120}
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <fieldset>
          <legend>Access</legend>
          <div className="cli-login-access">
            {(["read", "write"] as const).map((value) => (
              <label key={value}>
                <input
                  type="radio"
                  name="access"
                  checked={permission === value}
                  onChange={() => setPermission(value)}
                />
                {value === "read" ? "Read only" : "Read and write"}
              </label>
            ))}
          </div>
        </fieldset>
      </fieldset>
      <div className="cli-login-code">
        <div>
          Code<p>Check that it matches your terminal.</p>
        </div>
        <code>
          {request.code.slice(0, 3)} {request.code.slice(3)}
        </code>
      </div>
      {failure && <p role="alert">{failure}</p>}
      <div className="cli-login-actions">
        {cancel}
        <button type="button" disabled={!selected || !name.trim() || pending} onClick={connect}>
          {pending ? "Connecting…" : "Connect"}
        </button>
      </div>
    </>
  );
}
