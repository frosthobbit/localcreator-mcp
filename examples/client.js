import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export async function open(config, desktop = false) {
  const client = new Client({ name: "counter-example", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../src/server.js", import.meta.url)),
      ...(desktop ? ["--desktop"] : []),
      config,
    ],
  });
  await client.connect(transport);
  return {
    names: async () => (await client.listTools()).tools.map((t) => t.name),
    call: async (name, args = {}) =>
      JSON.parse(
        (await client.callTool({ name, arguments: args })).content[0].text,
      ),
    close: () => client.close(),
  };
}
export async function wait(api, request_id) {
  for (let n = 0; n < 90; n++) {
    const r = await api.call("status", { request_id });
    if (!["running", "busy"].includes(r.state)) return r;
    await sleep(500);
  }
  return { state: "timeout" };
}
