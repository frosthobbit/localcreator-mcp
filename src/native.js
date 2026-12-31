import path from "node:path";
import { realpathSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { desktopHost } from "./desktop-host.js";
import { replayReceipt } from "./core/request-replay.js";

const id = z.uuid().toLowerCase(),
  empty = z.strictObject({});
export const nativeTools = {
  list: [
    "Check the single local Desktop chat granted by the operator. No transcript.",
    empty,
  ],
  issue: ["Reserve an ID for one authorized Desktop continuation.", empty],
  continue: [
    "Send one explicitly authorized follow-up to the configured idle Desktop chat. Never steer or retry uncertain delivery.",
    z.strictObject({
      thread_id: id,
      request_id: id,
      prompt: z.string().trim().min(1).max(3500),
    }),
  ],
  status: [
    "Look up the original delivery and final answer, never the latest unrelated turn.",
    z.strictObject({ request_id: id }),
  ],
};
const sha = (value) => createHash("sha256").update(value).digest("hex");
const denied = (error) => ({ error });
const done = ["completed", "failed", "interrupted"];
const same = (a, b) =>
  typeof a === "string" && path.isAbsolute(a) && path.relative(a, b) === "";
export function directory(p) {
  if (
    !/^[a-z]:[\\/]/i.test(p) ||
    path.parse(path.resolve(p)).root === path.resolve(p) ||
    !same(realpathSync.native(p), p)
  )
    throw Error();
  const stat = statSync(p, { bigint: true });
  if (!stat.isDirectory()) throw Error();
  return [String(stat.dev), String(stat.ino)];
}
export function settings(file) {
  if (!path.isAbsolute(file) || !same(realpathSync.native(file), file))
    throw Error();
  const c = z
    .strictObject({
      project: z.string(),
      home: z.string(),
      source: id,
      target: id,
      allowSend: z.boolean(),
    })
    .parse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  const folder = path.dirname(file);
  const ids = [directory(c.project), directory(c.home), directory(folder)];
  for (const location of [folder, c.home]) {
    const rel = path.relative(c.project, location);
    if (!(
      path.isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(".." + path.sep)
    ))
      throw Error();
  }
  if (c.allowSend && c.source === c.target) throw Error();
  return { ...c, folder, scope: sha(JSON.stringify([c, ids])) };
}
function checkThread(page, expected, c) {
  const t = page?.thread;
  if (
    t?.id !== expected ||
    t.kind !== "codex" ||
    t.hostId !== "local" ||
    !same(t.cwd, c.project)
  )
    throw Error();
  return t.status?.type;
}
function idle(page, c) {
  const state = checkThread(page, c.target, c);
  const last = page.turns?.[0];
  return ["idle", "notLoaded"].includes(state) &&
    done.includes(last?.status) &&
    id.safeParse(last.id).success
    ? last.id
    : null;
}
function envelope(source, prompt) {
  return (
    "<codex_delegation>\n  <source_thread_id>" +
    source +
    "</source_thread_id>\n  <input>" +
    prompt +
    "</input>\n</codex_delegation>"
  );
}
function matches(turn, digest) {
  return turn.items?.some((i) => {
    if (
      i.type !== "functionCallOutput" ||
      i.namespace !== "codex_app" ||
      i.name !== "send_message_to_thread" ||
      i.truncated === true
    )
      return false;
    const out = i.output;
    const text =
      out?.truncated === false
        ? out.text
        : i.truncated === false && typeof out === "string"
          ? out
          : i.truncated === false &&
              Array.isArray(out) &&
              out.every(
                (p) =>
                  p.type === "input_text" &&
                  p.truncated !== true &&
                  typeof p.text === "string",
              )
            ? out.map((p) => p.text).join("")
            : null;
    return typeof text === "string" && sha(text) === digest;
  });
}
export function nativeBridge(file, connect = desktopHost) {
  let c,
    db,
    connection,
    closed = false;
  const current = () => {
    if (closed || settings(file).scope !== c.scope) throw Error();
  };
  function init() {
    if (c) {
      current();
      return;
    }
    const cfg = settings(file);
    const ledger = new DatabaseSync(path.join(cfg.folder, "desktop.sqlite"));
    try {
      ledger.exec(
        "PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY,scope TEXT,fp TEXT,target TEXT,boundary TEXT,digest TEXT,receipt TEXT,locked INTEGER DEFAULT 0); CREATE UNIQUE INDEX IF NOT EXISTS one_writer ON requests(target) WHERE locked=1",
      );
    } catch (e) {
      ledger.close();
      throw e;
    }
    c = cfg;
    db = ledger;
  }
  const get = (rid) =>
    db
      .prepare("SELECT * FROM requests WHERE id=? AND scope=?")
      .get(rid, c.scope);
  function save(rid, result, lock) {
    db.prepare(
      "UPDATE requests SET receipt=?,locked=? WHERE id=? AND scope=?",
    ).run(JSON.stringify(result), lock, rid, c.scope);
    return result;
  }
  async function host() {
    current();
    const h = await (connection ??= connect(c));
    current();
    return h;
  }
  async function observe(row) {
    if (!row) return { state: "unknown" };
    if (!row.locked)
      return row.receipt
        ? JSON.parse(row.receipt)
        : { state: row.fp ? "unknown" : "unused" };
    if (!row.digest) return { state: "unknown" };
    const h = await host();
    const page = await h.read(c.target, "history");
    current();
    const live = checkThread(page, c.target, c);
    const cut = page.turns.findIndex((t) => t.id === row.boundary);
    if (cut < 1) return { state: "unknown" };
    const found = page.turns
      .slice(0, cut)
      .filter((t) => matches(t, row.digest));
    if (found.length !== 1 || !id.safeParse(found[0].id).success)
      return { state: "unknown" };
    const turn = found[0];
    const receipt = row.receipt && JSON.parse(row.receipt);
    if (receipt?.turn_id && receipt.turn_id !== turn.id)
      return { state: "unknown" };
    const ref = { request_id: row.id, thread_id: c.target, turn_id: turn.id };
    if (!done.includes(turn.status)) {
      const flags = page.thread.status.activeFlags ?? [];
      return {
        ...ref,
        state:
          live === "active" && turn.status === "inProgress"
            ? flags.some((f) =>
                ["waitingOnApproval", "waitingOnUserInput"].includes(f),
              )
              ? "needs_attention"
              : "running"
            : "unknown",
      };
    }
    const result = { ...ref, state: turn.status };
    const answer = turn.items.findLast(
      (i) => i.type === "agentMessage" && i.phase === "final_answer",
    );
    if (
      turn.status === "completed" &&
      answer?.truncated !== true &&
      typeof answer?.text === "string" &&
      !turn.itemsTruncated &&
      !turn.truncated
    )
      result.answer = answer.text;
    // Persist only terminal identity. Re-read any answer under the current grant.
    db.prepare(
      "UPDATE requests SET locked=0,receipt=? WHERE id=? AND locked=1",
    ).run(JSON.stringify({ ...ref, state: turn.status }), row.id);
    return result;
  }
  async function status(row) {
    if (!row?.locked && row?.digest && row.receipt) {
      const saved = JSON.parse(row.receipt);
      if (done.includes(saved.state)) {
        const result = await observe({ ...row, locked: 1 });
        return result.turn_id === saved.turn_id ? result : saved;
      }
    }
    return observe(row);
  }
  async function send(a) {
    if (!c.allowSend || a.thread_id !== c.target) return denied("denied");
    const rid = a.request_id,
      fp = sha(JSON.stringify([c.target, a.prompt]));
    const row = get(rid);
    if (!row) return { state: "unknown" };
    if (row.fp)
      return row.fp !== fp
        ? denied("conflict")
        : replayReceipt(
            row.receipt ? JSON.parse(row.receipt) : { state: "unknown" },
            rid,
          );
    const claimed = db
      .prepare(
        "UPDATE requests SET fp=?,target=?,locked=1 WHERE id=? AND scope=? AND fp IS NULL AND NOT EXISTS (SELECT 1 FROM requests WHERE target=? AND locked=1)",
      )
      .run(fp, c.target, rid, c.scope, c.target);
    if (!claimed.changes) {
      const prior = get(rid);
      if (prior?.fp)
        return prior.fp !== fp
          ? denied("conflict")
          : replayReceipt(
              prior.receipt ? JSON.parse(prior.receipt) : { state: "unknown" },
              rid,
            );
      const rejected = denied("busy_or_unresolved");
      const changed = db
        .prepare(
          "UPDATE requests SET fp=?,receipt=? WHERE id=? AND scope=? AND fp IS NULL",
        )
        .run(fp, JSON.stringify(rejected), rid, c.scope);
      return changed.changes ? rejected : { state: "unknown" };
    }
    let attempted = false;
    try {
      const h = await host();
      checkThread(await h.read(c.source, "metadata"), c.source, c);
      const first = idle(await h.read(c.target), c);
      if (!first) return save(rid, denied("busy_or_unresolved"), 0);
      const marked =
        a.prompt +
        "\n\n[LocalCreator delivery reference: " +
        randomUUID() +
        "]";
      const digest = sha(envelope(c.source, marked));
      if (idle(await h.read(c.target), c) !== first)
        return save(rid, denied("busy_or_changed"), 0);
      current();
      db.prepare("UPDATE requests SET boundary=?,digest=? WHERE id=?").run(
        first,
        digest,
        rid,
      );
      attempted = true;
      const ack = await h.send(c.target, marked);
      current();
      if (
        ack?.threadId !== c.target ||
        (ack.hostId != null && ack.hostId !== "local")
      )
        throw Error();
      const result = {
        request_id: rid,
        thread_id: c.target,
        state: "accepted",
        ...(id.safeParse(ack.turnId).success ? { turn_id: ack.turnId } : {}),
      };
      db.prepare("UPDATE requests SET receipt=? WHERE id=? AND locked=1").run(
        JSON.stringify(result),
        rid,
      );
      return result;
    } catch {
      if (!attempted) return save(rid, denied("preflight_failed"), 0);
      return { request_id: rid, state: "unknown" };
    }
  }
  return {
    async call(name, args) {
      if (!Object.hasOwn(nativeTools, name)) return denied("invalid_tool");
      const parsed = nativeTools[name][1].safeParse(args);
      if (!parsed.success) return denied("invalid_arguments");
      try {
        init();
      } catch {
        return denied("configuration_or_storage_denied");
      }
      try {
        let value;
        if (name === "list") {
          const h = await host();
          const page = await h.read(c.target, "metadata");
          const state = checkThread(page, c.target, c);
          value = {
            threads: [
              {
                thread_id: c.target,
                state: ["idle", "notLoaded", "active"].includes(state)
                  ? state
                  : "unknown",
              },
            ],
            allow_send: c.allowSend,
          };
        } else if (name === "issue") {
          if (!c.allowSend) return denied("denied");
          const rid = randomUUID();
          db.prepare("INSERT INTO requests(id,scope) VALUES(?,?)").run(
            rid,
            c.scope,
          );
          value = { request_id: rid };
        } else if (name === "status")
          value = await status(get(parsed.data.request_id));
        else value = await send(parsed.data);
        current();
        return value;
      } catch {
        return name === "continue" || name === "status"
          ? { state: "unknown" }
          : denied("desktop_unavailable");
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await (await connection)?.close();
      } catch {
      } finally {
        db?.close();
      }
    },
  };
}
