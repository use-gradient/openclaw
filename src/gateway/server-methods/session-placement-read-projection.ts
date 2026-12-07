import { isDeepStrictEqual } from "node:util";
import type { AgentHarnessSessionRuntimeOwnership } from "../../agents/harness/types.js";
import type { GatewayStoredSessionTarget } from "../../config/sessions/combined-store-gateway.js";
import type { SessionRowDatabaseFacts } from "../../config/sessions/session-row-facts.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import { projectSessionActivitySummary } from "../session-activity-summary-state.js";
import { sessionModelRevision } from "../session-model-revision.js";
import { isSessionPermissionChangePending } from "../session-permission-change.js";
import type { GatewaySessionRow } from "../session-utils.types.js";

/** Acquire row facts once; presentation refreshes live permission and summary state. */
export function readSessionRowFacts(params: {
  cfg: OpenClawConfig;
  target: Pick<GatewayStoredSessionTarget, "agentId" | "storeTarget"> & { key: string };
  entry: SessionEntry;
  preparedRuntimeOwnership?: AgentHarnessSessionRuntimeOwnership | null;
  activitySummaryEnabled?: boolean;
  databaseFacts: Pick<SessionRowDatabaseFacts, "hasBoard" | "activitySummaryWatermark">;
}) {
  const { entry, preparedRuntimeOwnership, activitySummaryEnabled } = params;
  const { key, agentId } = params.target;
  const matchesRuntimeOwnership = (next: typeof preparedRuntimeOwnership) =>
    isDeepStrictEqual(preparedRuntimeOwnership, next);
  const hasBoard = params.databaseFacts.hasBoard;
  const revision = sessionModelRevision(entry, undefined, preparedRuntimeOwnership);
  let activitySummaryWatermark = params.databaseFacts.activitySummaryWatermark;
  const readActivitySummary = (cfg: OpenClawConfig) => {
    const summary = projectSessionActivitySummary({
      key,
      agentId,
      cfg,
      entry,
      enabled: activitySummaryEnabled,
      watermark: activitySummaryWatermark,
    });
    return summary && Object.freeze(summary);
  };
  let activitySummary = readActivitySummary(params.cfg);
  let presented:
    | Readonly<
        Pick<
          GatewaySessionRow,
          "sessionModelRevision" | "permissionModePending" | "activitySummary"
        >
      >
    | undefined;
  return {
    hasBoard,
    matchesRuntimeOwnership,
    matches(next: Omit<Parameters<typeof readSessionRowFacts>[0], "cfg">) {
      return (
        entry === next.entry &&
        key === next.target.key &&
        agentId === next.target.agentId &&
        activitySummaryEnabled === next.activitySummaryEnabled &&
        hasBoard === next.databaseFacts.hasBoard &&
        matchesRuntimeOwnership(next.preparedRuntimeOwnership) &&
        isDeepStrictEqual(activitySummaryWatermark, next.databaseFacts.activitySummaryWatermark)
      );
    },
    refreshActivitySummary(
      cfg: OpenClawConfig,
      databaseFacts?: Pick<SessionRowDatabaseFacts, "activitySummaryWatermark">,
    ) {
      if (databaseFacts) {
        activitySummaryWatermark = databaseFacts.activitySummaryWatermark;
      }
      activitySummary = readActivitySummary(cfg);
      presented = undefined;
    },
    present: () => {
      const permissionModePending = isSessionPermissionChangePending(entry.sessionId);
      if (presented && presented.permissionModePending === permissionModePending) {
        return presented;
      }
      presented = freezeTrustedJsonSnapshot({
        sessionModelRevision: revision,
        permissionModePending,
        activitySummary,
      });
      return presented;
    },
  };
}
