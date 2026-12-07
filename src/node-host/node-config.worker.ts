import {
  canonicalize,
  isOlderSnapshot,
  mergeFreshnessState,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { updateConfigMachineStateInDatabase } from "../state/config-machine-state-write.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import {
  normalizeStoredNodeHostConfig,
  type NodeHostConfig,
  type NodeHostGatewayConfig,
  type PreparedNodeHostConfig,
} from "./config-shared.js";
import {
  sameNodeHostOpenClawIdIdentity,
  sameNodeHostOpenClawIdScope,
  type SavedNodeHostOpenClawIdTarget,
} from "./openclaw-id-target.js";

/** Trust advances independently of startup endpoint selection and display/command updates. */
function mergeTargetTrust(
  current: SavedNodeHostOpenClawIdTarget,
  candidate: SavedNodeHostOpenClawIdTarget,
): SavedNodeHostOpenClawIdTarget {
  if (
    current.pin.binding_seq === candidate.pin.binding_seq &&
    canonicalize(current.evidence.binding.body) !== canonicalize(candidate.evidence.binding.body)
  ) {
    throw new Error("OpenClaw ID has conflicting bindings at the same sequence");
  }
  const binding = current.pin.binding_seq > candidate.pin.binding_seq ? current : candidate;
  const freshness = candidate.freshness
    ? mergeFreshnessState(current.freshness, candidate.freshness)
    : current.freshness;
  return { ...binding, ...(freshness ? { freshness } : {}) };
}

function mergeGatewayTrust(
  current: NodeHostGatewayConfig | undefined,
  candidate: NodeHostGatewayConfig | undefined,
): NodeHostGatewayConfig | undefined {
  if (
    current?.kind !== "openclaw-id" ||
    candidate?.kind !== "openclaw-id" ||
    !current.openclawId ||
    !candidate.openclawId ||
    !sameNodeHostOpenClawIdIdentity(current.openclawId, candidate.openclawId)
  ) {
    return candidate;
  }
  return {
    kind: "openclaw-id",
    openclawId: {
      ...mergeTargetTrust(current.openclawId, candidate.openclawId),
      relayUrl: candidate.openclawId.relayUrl,
      ...(candidate.openclawId.discoveryUrl
        ? { discoveryUrl: candidate.openclawId.discoveryUrl }
        : {}),
    },
  };
}

function configureNodeHostInWorker(
  [input]: [PreparedNodeHostConfig],
  { write }: WorkerWriteOperationContext,
): { config: NodeHostConfig; clearedCommands: boolean } {
  return write(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({
        stage: "transaction",
        facts: { kind: "node-worker-journal" },
      });
      let clearedCommands = false;
      const config = updateConfigMachineStateInDatabase<NodeHostConfig>(
        db,
        "nodeHost.config",
        (stored) => {
          const existing = stored === undefined ? undefined : normalizeStoredNodeHostConfig(stored);
          clearedCommands = input.allCommands === true && existing?.commands !== undefined;
          const commands = input.allCommands ? undefined : (input.commands ?? existing?.commands);
          return {
            version: 1,
            nodeId: input.explicitNodeId ?? existing?.nodeId ?? input.candidateNodeId,
            displayName:
              input.explicitDisplayName ?? existing?.displayName ?? input.fallbackDisplayName,
            gateway: mergeGatewayTrust(existing?.gateway, input.gateway),
            installedAppsSharing:
              input.installedAppsSharing ?? existing?.installedAppsSharing ?? false,
            ...(commands !== undefined ? { commands } : {}),
          };
        },
        input.updatedAtMs,
      );
      return { config, clearedCommands };
    },
    { operationLabel: "node-host.configure" },
  );
}

function refreshNodeHostOpenClawIdTargetInWorker(
  [input]: [
    {
      nodeId: string;
      expected: SavedNodeHostOpenClawIdTarget;
      target: SavedNodeHostOpenClawIdTarget;
      updatedAtMs: number;
    },
  ],
  { write }: WorkerWriteOperationContext,
): { target: SavedNodeHostOpenClawIdTarget; superseded: boolean } {
  return write(
    ({ db }) => {
      requestSqliteWorkerOperationAdmission({
        stage: "transaction",
        facts: { kind: "node-worker-journal" },
      });
      const result = { target: input.target, superseded: false };
      updateConfigMachineStateInDatabase<NodeHostConfig>(
        db,
        "nodeHost.config",
        (stored) => {
          const existing = stored === undefined ? undefined : normalizeStoredNodeHostConfig(stored);
          const current = existing?.gateway?.openclawId;
          if (
            !existing ||
            existing.nodeId !== input.nodeId ||
            existing.gateway?.kind !== "openclaw-id" ||
            !current ||
            !sameNodeHostOpenClawIdScope(current, input.expected) ||
            !sameNodeHostOpenClawIdScope(current, input.target)
          ) {
            throw new Error("OpenClaw ID node configuration changed during refresh");
          }
          const target = mergeTargetTrust(current, input.target);
          result.target = target;
          result.superseded =
            target.pin.binding_seq > input.target.pin.binding_seq ||
            Boolean(
              target.freshness?.snapshot &&
              (!input.target.freshness?.snapshot ||
                (input.target.freshness.snapshot.k_gw === target.freshness.snapshot.k_gw &&
                  isOlderSnapshot(input.target.freshness.snapshot, target.freshness.snapshot)) ||
                input.target.freshness.snapshot.binding_seq <
                  target.freshness.snapshot.binding_seq),
            );
          return {
            ...existing,
            gateway: { kind: "openclaw-id", openclawId: target },
          };
        },
        input.updatedAtMs,
      );
      return result;
    },
    { operationLabel: "node-host.refresh-openclaw-id-target" },
  );
}

/** Node host config persistence in the shared state database. */
export const nodeConfigOperations = {
  "nodeWorker.configure": configureNodeHostInWorker,
  "nodeWorker.refreshOpenClawIdTarget": refreshNodeHostOpenClawIdTargetInWorker,
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
