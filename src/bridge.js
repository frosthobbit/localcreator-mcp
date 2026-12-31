import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AppServerClient } from "./core/client.js";
import { replayReceipt } from "./core/request-replay.js";

const id = z.uuid();
const task = { request_id: id, prompt: z.string().trim().min(1).max(12000) };
export const tools = {
  issue: [
    "Reserve a fresh request ID before one create or continue.",
    z.strictObject({}),
  ],
  create: [
    "Start a read-only task in the configured project.",
    z.strictObject(task),
  ],
  continue: [
    "Continue an idle task owned by this connection.",
    z.strictObject({ ...task, thread_id: id }),
  ],
  list: ["List tasks owned by this connection.", z.strictObject({})],
  status: [
    "Check an exact request and its final answer. Never retry unknown delivery.",
    z.strictObject({ request_id: id }),
  ],
};
const hash = (s) => createHash("sha256").update(s).digest("hex");
const error = (code) => ({ error: code });
const terminal = ["completed", "failed", "interrupted"];
function config(file) {
  const c = z
    .strictObject({
      project: z.string(),
      profile: z.string(),
      codex: z.string(),
    })
    .parse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  const identities = [];
  for (const [k, p] of Object.entries(c)) {
    if (
      !/^[a-z]:[\\/]/i.test(p) ||
      path.relative(p, realpathSync.native(p)) ||
      path.parse(p).root === p
    )
      throw Error();
    const s = statSync(p, { bigint: true });
    if (
      k === "codex"
        ? !s.isFile() || path.basename(p).toLowerCase() !== "codex.exe"
        : !s.isDirectory()
    )
      throw Error();
    identities.push([String(s.dev), String(s.ino)]);
  }
  for (const [a, b] of [
    [c.project, c.profile],
    [c.profile, c.project],
    [c.project, c.codex],
  ]) {
    const r = path.relative(a, b);
    if (!path.isAbsolute(r) && r !== ".." && !r.startsWith(".." + path.sep))
      throw Error();
  }
  return { ...c, scope: hash(JSON.stringify([c, identities])) };
}

export function bridge(
  file,
  makeClient = (c) =>
    new AppServerClient({
      spawnProcess(executable, args, options) {
        const env = { CODEX_HOME: c.profile };
        for (const key of [
          "SystemRoot",
          "WINDIR",
          "USERPROFILE",
          "APPDATA",
          "LOCALAPPDATA",
          "TEMP",
          "TMP",
          "PATH",
          "PATHEXT",
          "COMSPEC",
        ]) {
          if (process.env[key]) env[key] = process.env[key];
        }
        return spawn(executable, args, { ...options, cwd: c.project, env });
      },
      executable: c.codex,
      codexHome: c.profile,
      args: ["app-server", "--listen", "stdio://"],
    }),
) {
  let c, db, client, starting;
  const sessions = new Map();
  const authorized = () => config(file).scope === c.scope;
  function connect() {
    const current = config(file);
    if (c && current.scope !== c.scope) throw Error();
    if (db) return;
    c = current;
    const ledger = new DatabaseSync(
      path.join(c.profile, "localcreator.sqlite"),
    );
    ledger.exec(
      "PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,scope TEXT, fingerprint TEXT,receipt TEXT)",
    );
    client = makeClient(c);
    db = ledger;
  }
  const get = (id) =>
    db
      .prepare("SELECT * FROM requests WHERE id=? AND scope=?")
      .get(id, c.scope);
  function state(s) {
    if (!s || !client.child || s.writer !== client.child || s.uncertain)
      return "unknown";
    if (s.sending) return "busy";
    if (
      [...client.approvals.requests.values()].some(
        (r) => r.thread_id === s.thread,
      )
    )
      return "needs_attention";
    return client.terminalTurnEvent(s.thread, s.turn)?.turn.status ?? "running";
  }
  async function status(row) {
    if (!row?.receipt)
      return { state: row && !row.fingerprint ? "unused" : "unknown" };
    const receipt = JSON.parse(row.receipt);
    if (!receipt.turn_id) return receipt;
    const s = sessions.get(receipt.thread_id);
    if (!s || s.writer !== client.child || !client.child)
      return { ...receipt, state: "unknown" };
    const final = client.terminalTurnEvent(s.thread, receipt.turn_id);
    if (!final)
      return {
        ...receipt,
        state: s.turn === receipt.turn_id ? state(s) : "unknown",
      };
    const { thread } = await client.request("thread/read", {
      threadId: s.thread,
      includeTurns: true,
    });
    if (
      thread.id !== s.thread ||
      path.relative(c.project, thread.cwd) ||
      !authorized()
    )
      throw Error();
    const turn = thread.turns.find((t) => t.id === receipt.turn_id);
    if (!turn || turn.status !== final.turn.status)
      return { ...receipt, state: "unknown" };
    const answer = turn.items.findLast(
      (i) =>
        i.type === "agentMessage" &&
        i.phase === "final_answer" &&
        i.truncated !== true,
    );
    return {
      ...receipt,
      state: turn.status,
      ...(turn.status === "completed" && answer ? { answer: answer.text } : {}),
    };
  }
  async function submit(name, a) {
    const rid = a.request_id;
    const fingerprint = hash(
      JSON.stringify([name, a.thread_id ?? null, a.prompt]),
    );
    const claimed = db
      .prepare(
        "UPDATE requests SET fingerprint=? WHERE id=? AND scope=? AND fingerprint IS NULL",
      )
      .run(fingerprint, rid, c.scope);
    if (!claimed.changes) {
      const row = get(rid);
      if (!row) return { state: "unknown" };
      if (row.fingerprint !== fingerprint) return error("conflict");
      return replayReceipt(
        row.receipt ? JSON.parse(row.receipt) : { state: "unknown" },
        rid,
      );
    }
    function save(value) {
      const receipt = { request_id: rid, ...value };
      db.prepare(
        "UPDATE requests SET receipt=? WHERE id=? AND scope=? AND fingerprint=?",
      ).run(JSON.stringify(receipt), rid, c.scope, fingerprint);
      return receipt;
    }
    let s;
    try {
      if (name === "create") {
        await (starting ??= client.start());
        if (!client.child || !authorized()) throw Error();
        const allocation = await client.request("thread/start", {
          cwd: c.project,
          sandbox: "read-only",
          ephemeral: false,
        });
        const { thread } = allocation;
        if (
          allocation.sandbox?.type !== "readOnly" ||
          allocation.sandbox.networkAccess !== false ||
          !["on-request", "untrusted"].includes(allocation.approvalPolicy) ||
          !id.safeParse(thread.id).success ||
          thread.status?.type !== "idle" ||
          sessions.has(thread.id) ||
          path.relative(c.project, thread.cwd) ||
          path.relative(c.project, allocation.cwd)
        )
          return save(error("host_policy_or_target"));
        s = { thread: thread.id, writer: client.child, sending: true };
        sessions.set(s.thread, s);
      } else {
        const target = sessions.get(a.thread_id);
        if (!target) return save(error("denied"));
        if (!terminal.includes(state(target)))
          return save(error("busy_or_unknown"));
        s = target;
        s.sending = true;
        const { thread } = await client.request("thread/read", {
          threadId: s.thread,
          includeTurns: true,
        });
        if (
          thread.id !== s.thread ||
          thread.status?.type !== "idle" ||
          path.relative(c.project, thread.cwd) ||
          thread.turns.at(-1)?.id !== s.turn ||
          !terminal.includes(thread.turns.at(-1)?.status)
        )
          throw Error();
      }
      if (!authorized() || !s.writer || s.writer !== client.child)
        throw Error();
      const { turn } = await client.request("turn/start", {
        threadId: s.thread,
        input: [{ type: "text", text: a.prompt, text_elements: [] }],
      });
      s.turn = id.parse(turn.id);
      s.sending = false;
      return save({ thread_id: s.thread, turn_id: s.turn, state: "accepted" });
    } catch {
      if (s) s.uncertain = true;
      return { request_id: rid, state: "unknown" };
    }
  }
  return {
    async call(name, args) {
      if (!Object.hasOwn(tools, name)) return error("invalid_tool");
      const parsed = tools[name][1].safeParse(args);
      if (!parsed.success) return error("invalid_arguments");
      try {
        connect();
      } catch {
        return error("configuration_or_storage_denied");
      }
      try {
        if (name === "issue") {
          const rid = randomUUID();
          db.prepare("INSERT INTO requests(id,scope) VALUES(?,?)").run(
            rid,
            c.scope,
          );
          return { request_id: rid };
        }
        if (name === "list")
          return {
            threads: [...sessions.values()].map((s) => ({
              thread_id: s.thread,
              state: state(s),
            })),
          };
        const result =
          name === "status"
            ? await status(get(args.request_id))
            : await submit(name, parsed.data);
        return authorized() ? result : error("denied");
      } catch {
        return { state: "unknown" };
      }
    },
    close() {
      client?.close();
      db?.close();
    },
  };
}
