# `@corespeed/lore-cli`

JSON command-line client for Lore, built on `@corespeed/lore-sdk`. Direct Memory commands and
human-reviewed `memory propose` submissions share the stable `/api/v1` contract.
Proposal submissions may repeat `--code-evidence ARTIFACT_UUID:RELATIONSHIP`; the
relationship is `supports`, `contradicts`, `implements`, or `rationale`, and Code,
Memory, and Observation evidence share one 50-item limit.
`episode record --stdin` durably records raw evidence without exposing private
content in process arguments. `code dependencies callers|callees` queries one
exact repository commit and accepts exactly one symbol or repository-relative
source path. `memory link` and `memory unlink` write and delete a Memory Link by its
source, target, and `--kind`: repeating a link is safe, and it replaces an existing
Link whole (an omitted `--weight` becomes 1 and omitted `--metadata` becomes `{}`); a
repeated unlink reports `not_found` once the Link is gone. `memory links <memory-id>`
prints one page of that Memory's Links (`--direction outbound|inbound`, `--limit`,
`--cursor`) with the next cursor. Run `lore --help` for the command surface.

Requires Bun 1.4.2 or newer. Install with `bun add --global @corespeed/lore-cli`
and run `lore --help`. The executable disables automatic `.env` loading.

## Connect a device

```sh
lore login --url https://lore.example.com
```

1. Replace the example URL with your Lore server address.
2. Check that the code in your browser matches the code in your terminal.
3. Select a workspace and check the device name. Lore selects **Read only** by default.
4. Select **Read and write** only if your tools need to change data. Select **Connect**.

Lore stores one login per server in the system credential store.
It configures Codex and Claude Code if it finds them. Use `--client none` for CLI access alone.
Use the same `--url` or set `LORE_URL` for later commands.
Explicit environment credentials take priority.

To stop access, revoke the device credential in **Agents**.
Run `lore logout` with the same server address to remove the local copy.

See the repository's [developer integration guide](https://github.com/corespeed-io/lore/blob/main/docs/developer-integration.md)
for setup.
