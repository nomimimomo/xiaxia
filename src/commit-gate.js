export function evaluateCommitGate(result, { expectedFloorIds = [], finishReason } = {}) {
  const rows = result?.good ?? result?.records;
  const ids = result?.floorIds ?? result?.receivedFloorIds ?? rows?.map(row => row.floorId ?? row.id);
  const missingFloorIds = expectedFloorIds.filter(id =>
    result?.missingFloorIds?.includes(id) || result?.errors?.includes(id) ||
    (ids ? !ids.includes(id) : !result?.missingFloorIds && (expectedFloorIds.length > 1 || !result?.summary)));
  const truncated = result?.truncated === true ||
    [finishReason, result?.finishReason].some(reason => /^(length|max_tokens)$/i.test(reason));
  let decision = "commit";
  if (!result || truncated || result.parseTier === "invalid_json_structure") decision = "quarantine";
  else if (result.needsReview) decision = "quarantine_review";
  else if (missingFloorIds.length) decision = "partial_requeue";
  return { decision, missingFloorIds, shouldHalveBatch: truncated,
    canWriteRecords: decision === "commit", canAdvanceAutoHide: decision === "commit" };
}
