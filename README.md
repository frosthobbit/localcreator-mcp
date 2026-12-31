# LocalCreator MCP

Continue a specific local Codex Desktop chat from a trusted MCP client. Ask a follow-up, check the exact turn and retrieve its final answer, even after reconnecting.

[Desktop quick start](#desktop-quick-start) · [Separate read-only tasks](#separate-read-only-tasks) · [简体中文](README.zh-CN.md) · [Security](SECURITY.md)

**0.1.0 · Windows · free and open source under MIT.** Tested on Windows 10 build 19045, Node 24.21.0, npm 12.2.0, Desktop 26.1218.14179.0 and installed codex-app-tools 26.1218.102019. Uses the locally installed proprietary helper unchanged, not a promise of a stable or officially supported API. No Desktop files are distributed.

LocalCreator is an independent, community-developed project. It is not affiliated with, endorsed by, or sponsored by OpenAI. Codex and ChatGPT are products of OpenAI.

## Desktop quick start

Use a trusted single-user Windows machine. Sign in to Codex Desktop and keep one instance open. Use an ordinary local project and two local Codex chats in that exact folder: a source chat you control and a separate target with at least one completed turn. Use the actual thread IDs, not titles, web chat links or project IDs. Do not grant a chat with sensitive content. Native messages use its existing permissions and may trigger tools or paid work.

1. Install Node and run these commands in the extracted source folder. Desktop mode does not require a separate CLI installation.

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
$project = Read-Host 'Absolute project folder'
$target = Read-Host 'Target Codex thread ID'
node scripts/setup.js $project $target
```

2. This verifies the same-user Desktop instance and exact local working directory, then writes a **read-only** grant under LocalAppData. The helper is found under CODEX_HOME or the default .codex directory. Copy the printed file path (not the JSON quotes) into this prompt:

```powershell
$grant = Read-Host 'Read-only grant path'
node examples/desktop.js $grant list
```

3. If the listed ID matches and you explicitly authorize sending, create a separate send grant. Use only your own legitimate source chat in that project. Do not use an unrelated thread as the sender.

```powershell
$source = Read-Host 'Source Codex thread ID'
node scripts/setup.js $project $target --send-from $source
$sendGrant = Read-Host 'Send grant path'
node examples/desktop.js $sendGrant send "Based on the previous counter value, add eight. Reply only with the number. No tools."
```

4. In a trusted stdio MCP client use the **client** object printed by setup (absolute command and args). Keep that output local. The server exposes list, issue, continue and status. Get a fresh request_id from issue. Pass it, the exact thread_id from list and the authorized prompt to continue. Save the ID before sending. Use status with that ID until terminal. For example:

```powershell
$rid = Read-Host 'Original request ID'
node examples/desktop.js $sendGrant status $rid
```

**Observed handoff:** a separate Desktop chat had the value 3721. The bridge asked for the prior value plus eight without repeating it. The same chat answered COUNTER-3729. Two concurrent submissions with one ID produced one turn. A busy follow-up was rejected, and a fresh client recovered the same turn. The initial chat was created via Desktop tools, not by hand. The Desktop input box was then used to add one more, returning COUNTER-3730. The same chat continued through the bridge. LocalCreator adds no per-message approval gate. Desktop retains its existing permissions. The test chat already had write access, so a restricted approval dialog was not exercised.

### Operational limits

- No arbitrary chat browser, no account export, no approval override and no automatic retry. The bridge appends a unique delivery reference. It checks the source, project and target, checks idle state twice, and correlates the exact delegation after the prior turn. A human can still start work in the interval before delivery: avoid simultaneous writers.
- accepted is not completed. A duplicate returns historical evidence only. On busy_or_unresolved, finish polling the original request. needs_attention means check Desktop yourself. A new chat, steering or forced cancellation is never used as fallback.
- A reply may be unknown until history appears. Only the newest ten turns are inspected. Truncated or missing evidence, mismatched paths, ambiguous delivery or a crash can leave the writer blocked. Check Desktop and the original ID; never reset the ledger or change IDs to repeat uncertain work. Final text is not stored in the ledger and may no longer be retrievable. Output is not a complete transcript.
- If setup stops, check the exact project, two distinct IDs for sending, a single installed helper version, the signed-in Windows account, installed app package and PowerShell policy. Do not disable security policy or copy the helper. Re-check compatibility after updates.
- To revoke, close the client and remove its send configuration from use, including the local send grant. A read-only grant does not revoke a separate send grant. Keep desktop.sqlite for reconciliation. Remove dedicated data only after resolving outstanding requests. Closing the client does not cancel an accepted Desktop task.

## Separate read-only tasks

This independent mode uses Codex CLI 0.146.0, not Desktop. It supports create, list, continue, issue and status on its own connection. It cannot hand off a newly created task to the Desktop adapter. Test it with a synthetic provider:
The example solves a common handoff problem: ask for a counter design, add a reset button in the same context, then retrieve the first answer without accidentally returning the second.

Install Node and Codex CLI separately. In PowerShell, from this directory:

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
$exe = (Get-Command codex.exe).Source
node tests/host.js $exe
```

The last command creates a temporary project and profile, binds a loopback fixture on a random port and checks both turns through the included SDK client. No model login is needed for this test. Expect a PASS line. It tests message flow, not model quality. Host software may perform its own background networking.

## Use with your own provider

Use only a trusted client and a dedicated, non-sensitive Windows environment. Create two **separate** local folders: a test project and a dedicated Codex profile. Configure your provider and sign in separately for that profile if required. Start with no external tools or plugins. No Desktop installation is required. A real model may incur charges.

Copy [config.example.json](config.example.json) **outside the source and project**. Set project and profile to those existing absolute directories and codex to the real absolute path of the installed codex.exe. Use forward slashes, no junctions. To resolve the binary:

```powershell
node -p "require('fs').realpathSync.native(process.argv[1])" (Get-Command codex.exe).Source
```

For example, with the configuration at D:/LocalDemo/config.json:

```powershell
node examples/counter.js D:/LocalDemo/config.json
```

The included MCP SDK client starts the server on stdio, prints tool names, sends two prompts and closes. For another local stdio client, use the absolute node.exe as the command and two arguments: the absolute path to src/server.js and the absolute configuration filename. Use one persistent connection, not a fresh server per tool.

## How the handoff works

Client → MCP stdio → LocalCreator → private child process running Codex App Server → configured provider. SQLite in the dedicated profile records issued IDs, fingerprints and acknowledgements, not answer text. Codex itself can retain full history.

1. Call **issue** with {}. Pass its request_id and a prompt to **create**. Record the returned thread_id and turn_id. Accepted means submitted, not completed.
2. Poll **status** with that request_id. A completed turn can include its final answer. If the host does not supply a complete final_answer item, no answer is returned.
3. **list** returns only threads created on this connection. After completion, call **issue** again, then **continue** with the new request_id, the same thread_id and another prompt. Use the new ID for its answer.
4. For a lost reply, check **status** with the original ID. Same input replays the original receipt; a changed target or prompt conflicts. Replayed receipts are historical. Missing IDs and uncertain delivery never authorize resubmission. Never substitute a new ID to retry an unknown outcome.

## Limits and troubleshooting

- configuration_or_storage_denied: check all three real paths, valid JSON, writable profile and unchanged configuration. Restart after a deliberate configuration change.
- host_policy_or_target: requires confirmed readOnly without sandbox network access, on-request or untrusted approval and the specified working directory. Do not relax host policy to resolve this.
- busy_or_unknown: the continuation did not start. Check the prior turn. needs_attention means native input is pending; this client cannot approve it. Do not assume a Desktop prompt exists.
- failed, interrupted and unknown are not success. After disconnect, restart or timeout treat unresolved work as unknown; inspect the dedicated profile before taking further action. No recovery of live ownership, GUI synchronization, arbitrary history, remote listener or file editing.
- To stop, close the client after the turn finishes. This closes its child server. To uninstall, remove the client entry and source directory. Retain profile and ledger together until all requests are reconciled. Back up needed results and separately remove dedicated data only when no longer needed.

## Maintenance and license

Personal project, no fixed release schedule or guaranteed support. Reproducible reports and reviewed contributions are welcome. Changes are integrated upstream before the next stable export. Never post credentials or real conversations. See [security reporting](SECURITY.md).

LocalCreator MCP is available under the [MIT License](LICENSE). Node, Codex and dependencies are installed separately and retain their own terms.
