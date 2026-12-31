// Response-only metadata: never rewrite the original receipt or submit again.
export function replayReceipt(value, requestId) {
  const { task_feedback, ...receipt } = value ?? {};
  return { ...receipt, request_id: requestId, replayed: true, no_new_submission: true,
    receipt_scope: 'historical_request' };
}
