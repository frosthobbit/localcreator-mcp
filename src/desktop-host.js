import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { discoverDesktopPipe } from "./core/desktop-discovery.js";

export function resolveHelper(home) {
  const dir = path.join(
    home,
    "plugins",
    "cache",
    "openai-bundled",
    "codex-app-tools",
  );
  const matches = readdirSync(dir, { withFileTypes: true }).filter(
    (d) => d.isDirectory() && /^\d+\.\d+\.\d+$/.test(d.name),
  );
  if (matches.length !== 1) throw Error("helper_selection");
  const version = matches[0].name;
  const folder = path.join(dir, version);
  const manifest = JSON.parse(
    readFileSync(path.join(folder, ".codex-plugin", "plugin.json"), "utf8"),
  );
  const file = path.join(folder, "server.mjs");
  if (
    manifest.name !== "codex-app-tools" ||
    manifest.version !== version ||
    manifest.author?.name !== "OpenAI" ||
    !statSync(file).isFile() ||
    path.relative(file, realpathSync.native(file))
  )
    throw Error("helper_identity");
  return { file, version };
}

export async function desktopHost(config) {
  const { file } = resolveHelper(config.home);
  const pipe = await discoverDesktopPipe();
  const client = new Client({ name: "localcreator-mcp", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [file],
    cwd: path.dirname(file),
    env: {
      CODEX_APP_TOOLS_PIPE_PATH: pipe,
      CODEX_APP_TOOLS_CALLER_HOST_ID: "local",
      CODEX_APP_TOOLS_DEFERRED: "1",
    },
    stderr: "ignore",
  });
  try {
    await client.connect(transport, { timeout: 10000 });
    const { tools } = await client.listTools({}, { timeout: 10000 });
    for (const [name, fields] of Object.entries({
      read_thread: [
        "hostId",
        "threadId",
        "turnLimit",
        "includeOutputs",
        "maxOutputCharsPerItem",
        "includeTurns",
      ],
      send_message_to_thread: ["hostId", "threadId", "prompt"],
    })) {
      const spec = tools.find((t) => t.name === name);
      if (!spec || fields.some((f) => !spec.inputSchema.properties[f]))
        throw Error("incompatible");
    }
    async function call(name, args) {
      const r = await client.callTool(
        { name, arguments: args, _meta: { "openai/threadId": config.source } },
        undefined,
        { timeout: 20000 },
      );
      if (r.isError) throw Error("rejected");
      return (
        r.structuredContent ??
        JSON.parse(
          r.content
            .filter((i) => i.type === "text")
            .map((i) => i.text)
            .join(""),
        )
      );
    }
    return {
      read: (threadId, mode = "head") =>
        call("read_thread", {
          hostId: "local",
          threadId,
          includeTurns: mode !== "metadata",
          turnLimit: mode === "history" ? 10 : 1,
          includeOutputs: mode === "history",
          maxOutputCharsPerItem: mode === "history" ? 20000 : 0,
        }),
      send: (threadId, prompt) =>
        call("send_message_to_thread", { hostId: "local", threadId, prompt }),
      close: () => client.close(),
    };
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
}
