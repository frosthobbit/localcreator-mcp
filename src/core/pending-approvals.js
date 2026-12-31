import { createHash, randomUUID } from 'node:crypto';
import { attentionFromStatus } from './thread-attention.js';

const interactiveMethods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request']);
const fail = code => Object.assign(new Error(code), { code, noTurnAttempted: true });

// Exists only for the App Server connection we own. No persisted-history inference.
export class PendingApprovals {
  constructor() { this.generation = randomUUID(); this.requests = new Map(); this.consumed = new Set(); this.closed = false; }
  observe(msg) {
    const p = msg.params ?? {};
    if (msg.method === 'serverRequest/resolved') { const key = JSON.stringify(p.requestId); this.requests.delete(key); this.consumed.add(key); }
    if (msg.method === 'turn/completed') {
      for (const [key, req] of this.requests) if (req.thread_id === p.threadId && req.turn_id === p.turn?.id) { this.requests.delete(key); this.consumed.add(key); }
    }
    if (this.closed || msg.id === undefined || !interactiveMethods.has(msg.method) || typeof p.threadId !== 'string') return false;
    const key = JSON.stringify(msg.id);
    if (this.consumed.has(key)) return true;
    const digest = createHash('sha256').update(JSON.stringify({ generation: this.generation, id: msg.id, method: msg.method, params: p })).digest('hex');
    // Keep all original fields for the human review, including environment/permission context.
    const details = structuredClone(p), bounded = JSON.stringify(details).length <= 20000;
    const complete = typeof p.command === 'string' && p.command.trim().length > 0 && typeof p.cwd === 'string' && p.cwd.length > 0 && typeof p.turnId === 'string';
    const supported = msg.method === 'item/commandExecution/requestApproval' && (p.kind == null || p.kind === 'command') && p.environmentId == null;
    const decisions = !Array.isArray(p.availableDecisions) || ['accept', 'decline'].every(d => p.availableDecisions.includes(d));
    this.requests.set(key, { request_id: key, request_sha256: digest, thread_id: p.threadId, turn_id: p.turnId ?? null,
      item_id: p.itemId ?? null, method: msg.method, details: bounded ? details : null, details_available: bounded,
      can_respond: supported && complete && bounded && decisions,
      response_unavailable_reason: !supported ? 'request_kind_unsupported' : !complete ? 'approval_details_incomplete' : !bounded ? 'approval_details_too_large' : !decisions ? 'one_time_decisions_unavailable' : null,
      observed_at: new Date().toISOString() });
    return true;
  }
  attention(threadId, status) {
    const attention = attentionFromStatus(status), pending = [...this.requests.values()].filter(r => r.thread_id === threadId);
    attention.response_unavailable_reason = 'no_observed_pending_request';
    const kinds = [...new Set([...attention.kinds, ...pending.map(r => r.method.endsWith('/requestApproval') ? 'approval' : 'user_input')])];
    if (pending.length) Object.assign(attention, { state: 'needs_attention', kind: kinds.length > 1 ? 'approval_or_input' : kinds[0], kinds, pending_requests: structuredClone(pending),
      details_available: pending.some(r => r.details_available), can_respond: pending.some(r => r.can_respond),
      response_unavailable_reason: pending.some(r => r.can_respond) ? null : 'No supported one-time response for these pending requests' });
    return attention;
  }
  async respond({ threadId, requestId, requestSha256, generation, decision }, write) {
    const req = this.requests.get(requestId);
    if (this.closed || generation !== this.generation || !req || req.thread_id !== threadId || req.request_sha256 !== requestSha256) throw fail('approval_expired_or_changed');
    if (!req.can_respond || !['allow_once', 'deny'].includes(decision)) throw fail('approval_response_unsupported');
    // Remove before writing: concurrent responses, disconnects and write errors never retry.
    this.requests.delete(requestId); this.consumed.add(requestId);
    try { await write({ id: JSON.parse(requestId), result: { decision: decision === 'allow_once' ? 'accept' : 'decline' } }); }
    catch { throw Object.assign(new Error('outcome_uncertain'), { code: 'outcome_uncertain', noTurnAttempted: false }); }
    return { status_code: 'decision_submitted', decision, request_id: requestId, applied: null, response_scope: 'same_owning_app_server', no_response_sent: false };
  }
  close() { this.closed = true; this.requests.clear(); this.consumed.clear(); }
}
