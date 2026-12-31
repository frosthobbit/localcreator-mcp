import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { open, wait } from "../examples/client.js";
import assert from "node:assert/strict";
const seen = [];
const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const data = Buffer.concat(chunks).toString();
  if (req.url.split("?")[0] === "/v1/responses")
    seen.push([
      data.includes("Count demo"),
      data.includes("Reset demo"),
      data.includes("Counter ready"),
    ]);
  if (!req.url.includes("responses")) {
    res.writeHead(404);
    res.end();
    return;
  }
  const text = data.includes("Reset demo") ? "Reset ready" : "Counter ready";
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
  send({ type: "response.created", response: { id: "resp_demo" } });
  setTimeout(() => {
    send({
      type: "response.output_item.done",
      item: {
        type: "message",
        id: "msg_demo",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text }],
      },
    });
    send({
      type: "response.completed",
      response: { id: "resp_demo", status: "completed", output: [] },
    });
    res.end();
  }, 1200);
});
const codex = fs.realpathSync.native(process.argv[2]);
const dir = fs.realpathSync.native(
  fs.mkdtempSync(path.join(os.tmpdir(), "counter-")),
);
const project = path.join(dir, "demo"),
  profile = path.join(dir, "profile");
fs.mkdirSync(project);
fs.mkdirSync(profile);
let api;
try {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  fs.writeFileSync(
    path.join(profile, "config.toml"),
    [
      'model_provider = "fixture"',
      'model = "gpt-5"',
      'approval_policy = "on-request"',
      'sandbox_mode = "read-only"',
      "[model_providers.fixture]",
      'name = "fixture"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api = "responses"',
      "supports_websockets = false",
    ].join("\n"),
  );
  const file = path.join(dir, "demo.json");
  fs.writeFileSync(file, JSON.stringify({ codex, profile, project }));
  api = await open(file);
  assert.deepEqual(await api.names(), [
    "issue",
    "create",
    "continue",
    "list",
    "status",
  ]);
  const call = api.call;
  const issue = async () => (await call("issue")).request_id;
  const a = { request_id: await issue(), prompt: "Count demo" };
  const [r, d] = await Promise.all([call("create", a), call("create", a)]);
  const first = r.turn_id ? r : d;
  assert.equal([r, d].filter((x) => x.replayed).length, 1);
  assert.equal(first.state, "accepted");
  const thread_id = first.thread_id;
  const b = { request_id: await issue(), thread_id, prompt: "Reset demo" };
  assert.equal((await call("continue", b)).error, "busy_or_unknown");
  assert.equal(
    (await call("create", { ...a, prompt: "changed" })).error,
    "conflict",
  );
  const firstResult = await wait(api, a.request_id);
  assert.equal(firstResult.answer, "Counter ready");
  b.request_id = await issue();
  const next = await call("continue", b);
  assert.equal(next.thread_id, thread_id);
  assert.notEqual(next.turn_id, first.turn_id);
  assert.equal((await wait(api, b.request_id)).answer, "Reset ready");
  assert.equal(
    (await call("status", { request_id: a.request_id })).answer,
    "Counter ready",
  );
  assert.equal((await call("list")).threads.length, 1);
  await api.close();
  api = await open(file);
  assert.equal((await api.call("create", a)).replayed, true);
  assert.equal(
    (await api.call("status", { request_id: a.request_id })).state,
    "unknown",
  );
  assert.equal((await api.call("list")).threads.length, 0);
  assert.equal(
    (
      await api.call("continue", {
        ...b,
        request_id: (await api.call("issue")).request_id,
      })
    ).error,
    "denied",
  );
  assert.deepEqual(seen, [
    [true, false, false],
    [true, true, true],
  ]);
  console.log(
    "PASS: real Codex App Server, synthetic responses, two turns, busy, replay, restart",
  );
} finally {
  await api?.close();
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, {
    recursive: true,
    force: true,
    maxRetries: 6,
    retryDelay: 250,
  });
}
