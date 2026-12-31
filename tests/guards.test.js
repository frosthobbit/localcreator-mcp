import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { bridge } from "../src/bridge.js";

test("default deny, host checks, unknown delivery and revocation", async (t) => {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "lc-")),
  );
  const file = path.join(dir, "config.json");
  const profile = path.join(dir, "profile"),
    project = path.join(dir, "project"),
    codex = path.join(dir, "codex.exe");
  fs.mkdirSync(profile);
  fs.mkdirSync(project);
  fs.writeFileSync(codex, "");
  const config = JSON.stringify({ profile, project, codex });
  let starts = 0,
    turns = 0,
    policy = "never";
  const client = {
    child: {},
    approvals: { requests: new Map() },
    close() {},
    start() {},
    async request(name) {
      if (name === "thread/start") {
        starts++;
        return {
          thread: { cwd: project, id: randomUUID(), status: { type: "idle" } },
          cwd: project,
          approvalPolicy: policy,
          sandbox: { type: "readOnly", networkAccess: false },
        };
      }
      turns++;
      throw Error("ack lost");
    },
  };
  const api = bridge(file, () => client);
  t.after(() => {
    api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const value of [null, "", "{", "{}", '{"project":[]}']) {
    if (value !== null) fs.writeFileSync(file, value);
    assert.equal(
      (await api.call("list", {})).error,
      "configuration_or_storage_denied",
    );
  }
  fs.writeFileSync(file, config);
  const issue = async () => (await api.call("issue", {})).request_id;
  const a = { request_id: await issue(), prompt: "Example" };
  for (const extra of [
    { project: profile },
    { approvalPolicy: "never" },
    { sandbox: "danger-full-access" },
    { thread_id: randomUUID() },
  ])
    assert.equal(
      (await api.call("create", { ...a, ...extra })).error,
      "invalid_arguments",
    );
  assert.equal(
    (
      await api.call("continue", {
        ...a,
        request_id: await issue(),
        thread_id: randomUUID(),
      })
    ).error,
    "denied",
  );
  assert.equal(
    (await api.call("create", { ...a, request_id: randomUUID() })).state,
    "unknown",
  );
  assert.equal(starts, 0);
  assert.equal((await api.call("create", a)).error, "host_policy_or_target");
  assert.equal(turns, 0);
  policy = "on-request";
  const b = { ...a, request_id: await issue() };
  assert.equal((await api.call("create", b)).state, "unknown");
  assert.equal((await api.call("create", b)).replayed, true);
  assert.equal(
    (await api.call("create", { ...b, prompt: "Different" })).error,
    "conflict",
  );
  assert.equal(
    (await api.call("status", { request_id: b.request_id })).state,
    "unknown",
  );
  assert.equal(turns, 1);
  fs.writeFileSync(file, "{}");
  assert.equal(
    (await api.call("status", { request_id: b.request_id })).error,
    "configuration_or_storage_denied",
  );
  assert.equal(
    (await api.call("create", b)).error,
    "configuration_or_storage_denied",
  );
});
