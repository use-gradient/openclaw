import type { EngineConnection } from "../infra/sql-connection.js";
import type { GitHubPublicationDeferral } from "../state/github-publication-worker.types.js";
import {
  listGitHubPublicationsForClaimInDatabase,
  listSharedGitHubPublicationsInDatabase,
  readGitHubPublicationRequest,
} from "./github-publication-store.worker.js";
import { listRepositoryGitHubPublicationsInDatabase } from "./github-repository-publication-read.worker.js";
import { matchesRepositoryGitHubPublicationClaim } from "./github-repository-publication.kernel.js";

/** Selection shares the destination transaction with deferral, including pending-result custody. */
export function selectGitHubPublicationDeferralsInDatabase(
  db: EngineConnection,
  kind: "shared" | "repository",
  selection: GitHubPublicationDeferral,
): string[] {
  if (selection.kind === "request") {
    if (kind !== "shared") {
      throw new Error("Exact deferral requires a shared GitHub publication.");
    }
    const expected = selection.row;
    const current = readGitHubPublicationRequest(db, { requestId: expected.request_id });
    return current &&
      current.request_digest === expected.request_digest &&
      current.claim_id === expected.claim_id &&
      current.run_id === expected.run_id &&
      current.environment_id === expected.environment_id &&
      current.owner_epoch === expected.owner_epoch &&
      current.placement_generation === expected.placement_generation &&
      current.gateway_instance_id === expected.gateway_instance_id &&
      (current.status === "requested" || current.status === "publishing")
      ? [current.request_id]
      : [];
  }
  if (selection.kind === "claim" || selection.kind === "claimMissingSnapshot") {
    if (selection.kind === "claimMissingSnapshot") {
      if (kind !== "shared") {
        throw new Error("Missing-snapshot deferral requires a shared GitHub publication.");
      }
      return listGitHubPublicationsForClaimInDatabase(db, selection.claim, { pendingOnly: true })
        .filter((row) => !row.source_head_commit || !row.source_index_tree || !row.workspace_tree)
        .map((row) => row.request_id);
    }
    return (
      kind === "shared"
        ? listGitHubPublicationsForClaimInDatabase(db, selection.claim, { pendingOnly: true })
        : listRepositoryGitHubPublicationsInDatabase(db, {
            sessionId: selection.claim.sessionId,
            ownerProfileId: null,
            pending: true,
          }).filter((row) => matchesRepositoryGitHubPublicationClaim(row, selection.claim))
    ).map((row) => row.request_id);
  }
  const localClaims = new Map(selection.localClaims?.map((claim) => [claim.sessionId, claim]));
  const rows = (
    kind === "shared"
      ? listSharedGitHubPublicationsInDatabase(db, { pending: true })
      : listRepositoryGitHubPublicationsInDatabase(db, { ownerProfileId: null, pending: true })
  ).filter((row) => {
    if (!row.claim_id) {
      return false;
    }
    const localClaim = kind === "shared" ? localClaims.get(row.session_id) : undefined;
    return (
      !localClaim ||
      localClaim.claimId !== row.claim_id ||
      localClaim.runId !== row.run_id ||
      localClaim.placementGeneration !== row.placement_generation
    );
  });
  // No placement owns a live turn claim, so every pending claimed request is deferred.
  return rows.map((row) => row.request_id);
}
