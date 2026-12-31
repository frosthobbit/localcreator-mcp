import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';

export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const context = new AsyncLocalStorage();
export function tracePoint(name) {
  const row = context.getStore();
  if (row?.timeline) row.timeline[name] = Math.round((performance.now() - origins.get(row)) * 100) / 100;
}
const origins = new WeakMap();
// Match only connection failures for its named pipe, never arbitrary ENOENTs.
const desktopPipeConnectFailure = /^(?:MCP error -\d+: )?connect (?:ENOENT|ECONNREFUSED) \\\\.\\pipe\\codex-app-tools-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export function failureKind(error) {
  if (error?.code === 'DESKTOP_TOOL_REJECTED') return 'tool_rejected';
  if (desktopPipeConnectFailure.test(error?.message ?? '')) return 'transport_closed';
  if (['EPIPE', 'ECONNRESET', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_PREMATURE_CLOSE', 'APP_SERVER_EOF'].includes(error?.code) || /(?:pipe|connection|transport) (?:is )?(?:closed|disconnected)/i.test(error?.message ?? '')) return 'transport_closed';
  if (error?.code === 'APP_SERVER_TIMEOUT' || error?.code === -32001 || /timed? ?out/i.test(error?.message ?? '')) return 'request_timeout';
  if (error?.code === 409 || /mcp_initialization_required|already initialized|not initialized/i.test(error?.message ?? '')) return 'initialization';
  if (['DESKTOP_CAPABILITY_MISSING', 'HELPER_SELECTION_REQUIRED'].includes(error?.code)) return 'capability';
  if (error?.code === -32602 || error?.code === -32600) return 'protocol_rejected';
  if (error?.code === 'LOCAL_BACKPRESSURE') return 'backpressure';
  return 'unknown';
}
export async function measure(stage, run) {
  const started = performance.now();
  let errorKind;
  try { return await run(); } catch (error) { errorKind = failureKind(error); throw error; }
  finally {
    const trace = context.getStore();
    if (trace) {
      const row = trace.stages[stage] ??= { count: 0, duration_ms: 0 };
      row.count++; row.duration_ms += Math.round((performance.now() - started) * 100) / 100;
      if (errorKind) row.error_kind = errorKind;
    }
  }
}
