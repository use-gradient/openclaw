import { err, type Result } from "@openclaw/normalization-core/result";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  type SessionsCreateParams,
} from "../../packages/gateway-protocol/src/index.js";
import type { NodeWorkerSupervisorTransport } from "./node-registry-private.js";
import { resolveSessionCreateInitialTurn } from "./server-methods/session-create-initial-turn.js";

export function validateSessionDeviceFolderSelection(
  params: SessionsCreateParams,
): ErrorShape | undefined {
  if (!params.deviceFolder) {
    return undefined;
  }
  const conflicts = [
    "worktree",
    "worktreeSource",
    "worktreeBaseRef",
    "worktreeName",
    "cwd",
    "projectId",
    "projectGitUrl",
    "repository",
    "execNode",
    "catalogId",
  ] as const;
  if (conflicts.some((key) => params[key] !== undefined)) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create deviceFolder cannot be combined with worktree, cwd, project, repository, execNode, or catalog selections",
    );
  }
  if (!params.deviceFolder.deviceId.trim() || !params.deviceFolder.path.trim()) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create deviceFolder requires a device and path",
    );
  }
  // The folder exists only after explicit dispatch; an inline turn would run before placement.
  if (resolveSessionCreateInitialTurn(params)?.hasInitialTurn !== false) {
    return errorShape(
      ErrorCodes.INVALID_REQUEST,
      "sessions.create deviceFolder cannot include an initial turn; dispatch the session with sessions.dispatch, then send the message with sessions.send.",
    );
  }
  return undefined;
}

/** Existing-folder sessions need a worker-hosting session host; this Gateway hosts none. */
export async function prepareSessionDeviceFolder(params: {
  folder: NonNullable<SessionsCreateParams["deviceFolder"]>;
  transport: NodeWorkerSupervisorTransport;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<
  Result<
    { deviceFolder: NonNullable<SessionsCreateParams["deviceFolder"]>; assertCurrent: () => void },
    ErrorShape
  >
> {
  params.assertCurrent();
  return err(
    errorShape(
      ErrorCodes.UNAVAILABLE,
      "Selected device is disconnected or does not support existing-folder sessions; connect an updated session host and retry.",
    ),
  );
}
