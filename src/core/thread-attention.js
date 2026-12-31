// Only current native status can establish attention; history is never proof.
export function attentionFromStatus(status) {
  const flags = status?.type === 'active' && Array.isArray(status.activeFlags) ? status.activeFlags : [];
  const kinds = [flags.includes('waitingOnApproval') && 'approval', flags.includes('waitingOnUserInput') && 'user_input'].filter(Boolean);
  const waiting = kinds.length > 1 ? 'approval_or_input' : kinds[0] ?? null;
  const known = status?.type === 'idle' || status?.type === 'active' && Array.isArray(status.activeFlags);
  return { state: waiting ? 'needs_attention' : known ? 'none' : 'unknown', kind: waiting,
    kinds, active_flags: flags, pending_requests: [], details_available: false,
    can_respond: false, response_unavailable_reason: 'Desktop native tools do not expose approval response or full pending request data' };
}
