import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { bridge, tools } from "./bridge.js";
import { VERSION } from "./core/metrics.js";

import { nativeBridge, nativeTools } from "./native.js";
const desktop = process.argv[2] === "--desktop";
const api = desktop ? nativeBridge(process.argv[3]) : bridge(process.argv[2]);
const exposed = desktop ? nativeTools : tools;
const server = new Server(
  { name: "localcreator-mcp", version: VERSION },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(exposed).map(([name, [description, schema]]) => ({
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { target: "draft-7" }),
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const result = await api.call(params.name, params.arguments ?? {});
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    isError: Boolean(result.error),
  };
});
server.onclose = () => api.close();
await server.connect(new StdioServerTransport());
process.stdin.once("end", () => server.close());
