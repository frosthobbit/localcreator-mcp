import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { desktopHost, resolveHelper } from "../src/desktop-host.js";
import { directory, settings } from "../src/native.js";

function thread(value) {
  const raw = value?.trim().replace(/^codex:\/\/threads\//i, "");
  return z.uuid().parse(raw).toLowerCase();
}
export async function setup(
  args,
  base = path.join(process.env.LOCALAPPDATA, "LocalCreator-MCP"),
) {
  const [root, chat, flag, control] = args;
  if (
    ![2, 4].includes(args.length) ||
    (args.length === 4 && flag !== "--send-from")
  )
    throw Error("usage");
  const target = thread(chat),
    source = control ? thread(control) : target;
  if (flag && source === target) throw Error("distinct");
  const home = fs.realpathSync.native(
    process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
  );
  const project = fs.realpathSync.native(path.resolve(root));
  directory(project);
  directory(home);
  const { version } = resolveHelper(home);
  const c = { home, project, source, target, allowSend: !!flag };
  const host = await desktopHost(c);
  try {
    for (const id of new Set([source, target])) {
      const { thread: t } = await host.read(id, "metadata");
      if (
        t?.id !== id ||
        t.hostId !== "local" ||
        t.kind !== "codex" ||
        !path.isAbsolute(t.cwd) ||
        path.relative(t.cwd, project)
      )
        throw Error("wrong_project");
    }
  } finally {
    await host.close();
  }
  const relative = path.relative(project, base);
  if (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep)
  )
    throw Error("state_location");
  fs.mkdirSync(base, { recursive: true });
  const folder = fs.realpathSync.native(base);
  const file = path.join(folder, target + (flag ? ".send.json" : ".read.json"));
  if (fs.existsSync(file)) {
    const prior = settings(file);
    if (Object.keys(c).some((k) => prior[k] !== c[k])) throw Error("existing");
  } else
    fs.writeFileSync(file, JSON.stringify(c, null, 2), {
      flag: "wx",
      mode: 0o600,
    });
  settings(file);
  return {
    file,
    version,
    client: {
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../src/server.js", import.meta.url)),
        "--desktop",
        file,
      ],
    },
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = await setup(process.argv.slice(2));
    console.log("Local Desktop verified. Keep these settings private.");
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(
      "Setup stopped:",
      {
        usage:
          "node scripts/setup.js PROJECT TARGET_ID [--send-from SOURCE_ID]",
        distinct: "Choose a separate local source chat.",
        wrong_project: "Check both chats belong to this exact local folder.",
        existing: "Existing grant differs. Review it locally; no overwrite.",
        state_location: "Keep the grant directory outside the project.",
        helper_selection: "Expected one installed Codex app tools version.",
        helper_identity: "Verify the installed Codex app tools package.",
      }[e.message] ??
        "Check IDs, paths, CODEX_HOME, one running Desktop instance and PowerShell permissions.",
    );
    process.exitCode = 1;
  }
}
