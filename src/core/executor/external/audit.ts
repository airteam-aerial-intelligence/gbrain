/**
 * X-Carrier-Run-Id: the external executor names the workflow run behind each
 * MCP call so gbrain's audit (mcp_request_log.params.carrier_run_id) can be
 * joined with the executor's run history. A label, never authority: a value
 * that is not 1..128 characters of [A-Za-z0-9._:-] is dropped.
 */
export const CARRIER_RUN_ID_HEADER = 'X-Carrier-Run-Id';

export function parseCarrierRunId(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  return v && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : undefined;
}

/** The audit params with the run id merged in (object params only; anything else is wrapped). */
export function withCarrierRunId(params: unknown, runId: string | undefined): unknown {
  if (!runId) return params;
  return params && typeof params === 'object' && !Array.isArray(params) ? { ...params as Record<string, unknown>, carrier_run_id: runId } : { params: params ?? null, carrier_run_id: runId };
}
