import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { nativeBridge } from "../src/native.js";

function fixture(t) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "lc-native-")),
  );
  const folder = path.join(root, "state"),
    project = path.join(root, "demo"),
    home = path.join(root, "home");
  for (const d of [folder, project, home]) fs.mkdirSync(d);
  const file = path.join(folder, "config.json");
  const c = {
    source: randomUUID(),
    target: randomUUID(),
    project,
    home,
    allowSend: true,
  };
  const grant = (overrides = {}) =>
    fs.writeFileSync(file, JSON.stringify({ ...c, ...overrides }));
  grant();
  const prior = { id: randomUUID(), status: "completed", items: [] };
  const s = {
    calls: 0,
    heads: 0,
    turns: [prior],
    state: { type: "idle" },
    cwd: project,
  };
  const host = {
    async read(id, mode) {
      if (!mode && ++s.heads === 2 && s.changed)
        s.turns.unshift({ ...prior, id: randomUUID() });
      return {
        thread: {
          id,
          hostId: "local",
          kind: "codex",
          cwd: s.cwd,
          status: s.state,
        },
        turns: s.turns,
      };
    },
    async send(id, prompt) {
      s.calls++;
      const turn = {
        id: randomUUID(),
        status: "inProgress",
        items: [
          {
            type: "functionCallOutput",
            name: "send_message_to_thread",
            namespace: "codex_app",
            output: {
              truncated: false,
              text:
                "<codex_delegation>\n  <source_thread_id>" +
                c.source +
                "</source_thread_id>\n  <input>" +
                prompt +
                "</input>\n</codex_delegation>",
            },
          },
        ],
      };
      s.turns.unshift(turn);
      if (s.lost) throw Error("ack lost");
      return { hostId: "local", threadId: id, turnId: turn.id };
    },
    async close() {},
  };
  const clients = [];
  function open() {
    const api = nativeBridge(file, async () => host);
    clients.push(api);
    return api;
  }
  const task = async (api) => ({
    thread_id: c.target,
    request_id: (await api.call("issue", {})).request_id,
    prompt: "Add reset",
  });
  t.after(async () => {
    for (const api of clients) await api.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return { s, grant, open, task, file, home, c };
}
test("grant, path, identity, input and revocation checks", async (t) => {
  const { s, open, task, grant, home, file } = fixture(t);
  const api = open(),
    a = await task(api);
  for (const extra of [
    { sandbox: "danger-full-access" },
    { approvalPolicy: "never" },
    { project: home },
    { source: randomUUID() },
  ])
    assert.equal(
      (await api.call("continue", { ...a, ...extra })).error,
      "invalid_arguments",
    );
  assert.equal(
    (await api.call("continue", { ...a, thread_id: randomUUID() })).error,
    "denied",
  );
  s.cwd = home;
  assert.equal((await api.call("continue", a)).error, "preflight_failed");
  grant({ allowSend: false });
  assert.equal(
    (await api.call("status", { request_id: a.request_id })).error,
    "configuration_or_storage_denied",
  );
  assert.equal((await open().call("continue", a)).error, "denied");
  for (const value of ["", "{}", "{"]) {
    fs.writeFileSync(file, value);
    assert.equal(
      (await open().call("list", {})).error,
      "configuration_or_storage_denied",
    );
  }
  assert.equal(s.calls, 0);
});
test("native busy, changed boundary and unknown delivery fail closed", async (t) => {
  const { s, open, task } = fixture(t);
  const api = open();
  s.state = { type: "active" };
  assert.equal(
    (await api.call("continue", await task(api))).error,
    "busy_or_unresolved",
  );
  s.state = { type: "idle" };
  s.heads = 0;
  s.changed = true;
  assert.equal(
    (await api.call("continue", await task(api))).error,
    "busy_or_changed",
  );
  assert.equal(
    (
      await api.call("continue", {
        ...(await task(api)),
        request_id: randomUUID(),
      })
    ).state,
    "unknown",
  );
  assert.equal(s.calls, 0);
});
test("concurrent clients, lost receipt, exact result, native approval, restart", async (t) => {
  const { s, open, task } = fixture(t);
  const a = open(),
    b = open(),
    r = await task(a);
  s.lost = true;
  const receipts = await Promise.all([
    a.call("continue", r),
    b.call("continue", r),
  ]);
  assert.equal(receipts.filter((x) => x.replayed).length, 1);
  assert.equal(s.calls, 1);
  assert.equal(
    (await b.call("continue", { ...r, prompt: "new" })).error,
    "conflict",
  );
  assert.equal(
    (await b.call("continue", await task(b))).error,
    "busy_or_unresolved",
  );
  await a.close();
  await b.close();
  const api = open(),
    ref = { request_id: r.request_id };
  s.state = { type: "active", activeFlags: ["waitingOnApproval"] };
  assert.equal((await api.call("status", ref)).state, "needs_attention");
  const turn = s.turns[0];
  turn.status = "completed";
  turn.items.push({
    type: "agentMessage",
    phase: "final_answer",
    text: "Done",
  });
  s.state = { type: "idle" };
  s.turns.unshift({
    id: randomUUID(),
    status: "completed",
    items: [{ type: "agentMessage", phase: "final_answer", text: "Other" }],
  });
  assert.equal((await api.call("status", ref)).answer, "Done");
  assert.equal((await api.call("continue", r)).replayed, true);
  assert.equal(s.calls, 1);
});
test("unproven turn never releases the writer or exposes another answer", async (t) => {
  const { s, open, task } = fixture(t);
  const api = open(),
    r = await task(api);
  await api.call("continue", r);
  s.turns[0].items[0].output.truncated = true;
  s.turns[0].status = "completed";
  assert.equal(
    (await api.call("status", { request_id: r.request_id })).state,
    "unknown",
  );
  assert.equal(
    (await api.call("continue", await task(api))).error,
    "busy_or_unresolved",
  );
  assert.equal(s.calls, 1);
});
