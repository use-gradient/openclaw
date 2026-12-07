import {
  AgentSelectionRequiredError,
  listAgentIds,
  tryResolveAgentOperationAgentId,
} from "../../agents/agent-scope-config.js";
import { tryProcessCwd } from "../../infra/safe-cwd.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { cloneEnvWithPlatformSemantics } from "../config-env-vars.js";
import { getRuntimeConfig } from "../io.js";
import { captureRuntimeConfigAsyncReader } from "../io.runtime.js";
import type { CapturedRuntimeConfigRead } from "../runtime-config-capture-state.js";
import { captureRuntimeConfig } from "../runtime-source-projection.js";
import { resolveStateDir } from "../state-dir.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { canonicalizeMainSessionAlias } from "./main-session.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { resolveSqliteSessionKey } from "./session-accessor.sqlite-scope.js";
import { acquireSessionActorStorage } from "./session-actor-storage-acquisition.js";
import {
  withSessionEntryReadOnlyInWorker,
  type SessionEntryReadWorkerOwner,
} from "./session-entry-read-runtime.js";
import { resolvePersistedSessionStoreOwnerForKey } from "./session-store-owner.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import type { SessionEntry } from "./types.js";

export type SessionKeyEntryReadInput = {
  sessionKey: string;
  agentId?: string;
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
};

export type SessionKeyStoreEntry = {
  cfg: OpenClawConfig;
  agentId: string;
  storePath: string;
  sessionKey: string;
  storeSessionKey: string;
  entry?: SessionEntry;
  storeReadFailed?: boolean;
};

/** Resolves the session store path and canonical row key that own a session key. */
export function resolveSessionStoreTargetForKey(params: {
  sessionKey: string;
  agentId?: string;
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
}): { cfg: OpenClawConfig; agentId: string; storePath: string; storeSessionKey: string } {
  const cfg = params.cfg ?? getRuntimeConfig();
  const sessionKey = normalizeStoreSessionKey(params.sessionKey);
  const parsed = parseAgentSessionKey(sessionKey);
  const requestedAgentId = params.agentId?.trim() ? normalizeAgentId(params.agentId) : undefined;
  const parsedAgentId = parsed?.agentId ? normalizeAgentId(parsed.agentId) : undefined;
  const surface = `session key "${params.sessionKey}"`;
  if (requestedAgentId && parsedAgentId && requestedAgentId !== parsedAgentId) {
    throw new AgentSelectionRequiredError(listAgentIds(cfg), {
      surface,
      hint: `Agent "${requestedAgentId}" does not own agent-scoped session key "${params.sessionKey}".`,
    });
  }
  const persistedStoreOwner = resolvePersistedSessionStoreOwnerForKey(cfg, sessionKey);
  if (
    requestedAgentId &&
    persistedStoreOwner.kind === "configured" &&
    requestedAgentId !== persistedStoreOwner.agentId
  ) {
    throw new AgentSelectionRequiredError(listAgentIds(cfg), {
      surface,
      hint: `The shared fixed-store row belongs to agent "${persistedStoreOwner.agentId}", not agent "${requestedAgentId}".`,
    });
  }
  if (persistedStoreOwner.kind === "retired") {
    throw new AgentSelectionRequiredError(listAgentIds(cfg), {
      surface,
      hint: `The shared fixed-store row belongs to retired agent "${persistedStoreOwner.agentId}".`,
    });
  }
  const resolvedAgentId =
    requestedAgentId ??
    parsedAgentId ??
    (persistedStoreOwner.kind === "configured" ? persistedStoreOwner.agentId : undefined) ??
    tryResolveAgentOperationAgentId(cfg);
  if (!resolvedAgentId) {
    throw new AgentSelectionRequiredError(listAgentIds(cfg), {
      surface,
      hint: "Pass an explicit agent owner for this session.",
    });
  }
  const storeSessionKey = resolveSqliteSessionKey(
    canonicalizeMainSessionAlias({ cfg, sessionKey, agentId: resolvedAgentId }),
    resolvedAgentId,
  );
  const canonicalOwner = resolvePersistedSessionStoreOwnerForKey(cfg, storeSessionKey);
  if (
    canonicalOwner.kind === "retired" ||
    (canonicalOwner.kind === "configured" && canonicalOwner.agentId !== resolvedAgentId)
  ) {
    throw new AgentSelectionRequiredError(listAgentIds(cfg), {
      surface: `session key "${storeSessionKey}"`,
      hint: "The stored fixed-store session has a different or retired owner. Select its recorded owner.",
    });
  }
  return {
    cfg,
    storeSessionKey,
    agentId: resolvedAgentId,
    storePath: resolveSessionStorePathCore(cfg.session?.store, {
      agentId: resolvedAgentId,
      env: params.env,
    }),
  };
}

/** Capture routing inputs before a read yields, retaining the caller's live assertion. */
async function captureSessionKeyReadContext(params: SessionKeyEntryReadInput) {
  const cwd = tryProcessCwd();
  const assertCallerCurrent = params.assertCurrent;
  const suppliedEnv = params.env ? cloneEnvWithPlatformSemantics(params.env) : undefined;
  const assertInputCurrent = () => {
    assertCallerCurrent?.();
    if (tryProcessCwd() !== cwd) {
      throw new Error("Session read working directory changed; retry the read.");
    }
  };
  assertInputCurrent();
  let assertCurrent = assertInputCurrent;
  let captured: CapturedRuntimeConfigRead;
  if (params.cfg) {
    captured = {
      config: captureRuntimeConfig(params.cfg),
      env: cloneEnvWithPlatformSemantics(process.env),
    };
  } else {
    const read = captureRuntimeConfigAsyncReader({
      capture: true,
      assertCurrent: assertInputCurrent,
    });
    captured = await read();
    assertCurrent = read.assertCurrent;
  }
  assertCurrent();
  const env = suppliedEnv ?? captured.env;
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  return { cfg: captured.config, env, assertCurrent };
}

async function withMemorySessionKeyEntryRead<T>(
  params: SessionKeyEntryReadInput,
  consume: (entry: SessionKeyStoreEntry | null) => T | Promise<T>,
): Promise<T> {
  const assertCurrent = () => params.assertCurrent?.();
  const binding = await acquireSessionActorStorage(
    {
      sessionKey: normalizeStoreSessionKey(params.sessionKey),
      agentId: params.agentId,
      env: params.env,
    },
    {
      create: false,
      lifetime: { assertCurrent, assertReadable: assertCurrent },
      authority: { assertCurrent, authorize: assertCurrent },
    },
  );
  if (!binding) {
    return consume(null);
  }
  try {
    const captured = await captureSessionKeyReadContext(params);
    const target = resolveSessionStoreTargetForKey({ ...params, ...captured });
    const entry = binding.actor.snapshot(binding.authority)?.entry;
    assertCurrent();
    return await consume({
      ...target,
      storePath: binding.path,
      sessionKey: params.sessionKey.trim(),
      entry,
    });
  } finally {
    await binding.actor.release();
  }
}

/** Read the canonical session row for a logical key; the consumer runs inside read custody. */
export async function withSessionKeyEntryRead<T>(
  params: SessionKeyEntryReadInput,
  consume: (
    entry: SessionKeyStoreEntry | null,
    owner: SessionEntryReadWorkerOwner | undefined,
  ) => T | Promise<T>,
): Promise<T> {
  const sessionKey = params.sessionKey.trim();
  params.assertCurrent?.();
  if (!sessionKey) {
    return consume(null, undefined);
  }
  if (isIncognitoSessionKey(sessionKey)) {
    return withMemorySessionKeyEntryRead(params, (entry) => consume(entry, undefined));
  }
  const { cfg, env, assertCurrent } = await captureSessionKeyReadContext(params);
  assertCurrent();
  const target = resolveSessionStoreTargetForKey({ ...params, sessionKey, cfg, env });
  const storeSessionKey = target.storeSessionKey;
  return await withSessionEntryReadOnlyInWorker(
    { agentId: target.agentId, storePath: target.storePath, sessionKey: storeSessionKey, env },
    assertCurrent,
    async (read, owner) => {
      assertCurrent();
      return consume(
        {
          cfg,
          agentId: target.agentId,
          storePath: target.storePath,
          sessionKey,
          storeSessionKey,
          entry: read.ok ? read.value : undefined,
          ...(!read.ok ? { storeReadFailed: true } : {}),
        },
        owner,
      );
    },
  );
}

export async function readSessionKeyEntryAsync(
  params: SessionKeyEntryReadInput,
): Promise<SessionKeyStoreEntry | null> {
  return withSessionKeyEntryRead(params, (entry) => entry);
}
