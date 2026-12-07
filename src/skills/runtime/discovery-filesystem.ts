import type { FsSafeNativeMode } from "@openclaw/fs-safe/config";
import { root as createRoot } from "@openclaw/fs-safe/root";
import type { resolveSandboxFsPathWithMounts } from "../../agents/sandbox/fs-paths.js";
import type { SandboxMountPlanInput } from "../../agents/sandbox/mount-plan.prepare.js";
import type { SandboxStateOwnerPath } from "../../agents/sandbox/state-owner-path.js";
import type { SandboxContext } from "../../agents/sandbox/types.js";
import type {
  SkillLibraryFilesystemInput,
  SkillLibraryFilesystemOutput,
} from "../library/filesystem.contract.js";
import type { Skill } from "../loading/skill-contract.js";
import type { SkillsSyncFilesystemOperation } from "../loading/workspace-skill-sync-files.js";

/** Catalogs carry snapshot admission; only the actual companion read touches the directory. */
export async function prepareSkillResourceRoot(
  directoryPath: string,
  identity: Skill["resourceRootIdentity"],
) {
  if (!identity) {
    throw new Error("Skill resource directory was not prepared by discovery");
  }
  if ("error" in identity) {
    throw new Error(identity.error);
  }
  return {
    async read(relativePath: string, maxBytes: number) {
      const resource = await createRoot(directoryPath);
      const admitted = await resource.stat(".");
      if (
        resource.rootReal !== identity.realPath ||
        admitted.exactIdentity?.dev.toString() !== identity.dev ||
        admitted.exactIdentity.ino.toString() !== identity.ino
      ) {
        throw new Error("Skill resource directory changed after preparation");
      }
      // This same Root rejects replacement between its identity check and the read.
      const { buffer } = await resource.read(relativePath, {
        maxBytes,
        symlinks: "reject",
        hardlinks: "reject",
      });
      return { buffer };
    },
  };
}

async function runFilesystemMutation<T>(
  operation: (assertCurrent: () => void) => Promise<T>,
  assertCurrent?: () => void,
  stateOwnerPath?: SandboxStateOwnerPath,
): Promise<T> {
  const { assertSandboxStateOwnerPathCurrent } =
    await import("../../agents/sandbox/state-owner-path.js");
  let refusal: { error: unknown } | undefined;
  try {
    return await operation(() => {
      if (stateOwnerPath) {
        assertSandboxStateOwnerPathCurrent(stateOwnerPath);
      }
      if (refusal) {
        throw refusal.error;
      }
      try {
        assertCurrent?.();
      } catch (error) {
        refusal = { error };
        throw error;
      }
    });
  } catch (error) {
    // The caller's refusal outranks any error the operation raised while unwinding.
    throw refusal ? refusal.error : error;
  }
}

export async function prepareSandboxMounts(
  input: SandboxMountPlanInput,
  assertCurrent?: () => void,
  stateOwnerPath?: SandboxStateOwnerPath,
) {
  const { prepareSandboxMountPlanFilesystem } =
    await import("../../agents/sandbox/mount-plan.prepare.js");
  return runFilesystemMutation(
    (assert) => prepareSandboxMountPlanFilesystem(input, assert),
    assertCurrent,
    stateOwnerPath,
  );
}

export async function prepareSandboxMountSources(
  input: SandboxMountPlanInput,
  assertCurrent?: () => void,
  stateOwnerPath?: SandboxStateOwnerPath,
) {
  const { ensureReadOnlyWorkspaceSkillMountSources } =
    await import("../../agents/sandbox/workspace-mounts.js");
  return runFilesystemMutation(
    (assert) => ensureReadOnlyWorkspaceSkillMountSources(input, assert),
    assertCurrent,
    stateOwnerPath,
  );
}

export async function syncSkillsFilesystem(
  operation: SkillsSyncFilesystemOperation,
  assertCurrent: (() => void) | undefined,
  onPhase: (phase: string) => void,
  stateOwnerPath?: SandboxStateOwnerPath,
) {
  const { runSkillsSyncFilesystem } = await import("../loading/workspace-skill-sync-files.js");
  return runFilesystemMutation(
    (assert) => runSkillsSyncFilesystem(operation, assert, onPhase),
    assertCurrent,
    stateOwnerPath,
  );
}

export async function runSkillLibraryFilesystemTask(
  input: SkillLibraryFilesystemInput,
  // Callers pass their current fs-safe policy; this thread already runs under it.
  _nativeMode?: FsSafeNativeMode,
): Promise<Exclude<SkillLibraryFilesystemOutput, { kind: "error" }>> {
  if (input.kind === "selection") {
    const { materializeSkillLibrarySelection } = await import("../library/filesystem.kernel.js");
    return {
      kind: "selection",
      entries: materializeSkillLibrarySelection(input.selections, input.revisions, {
        OPENCLAW_STATE_DIR: input.stateDir,
      }),
    };
  }
  const { readSkillLibraryManifestTreeOnWorker } = await import("../library/bundle.js");
  return {
    kind: "manifest",
    files: await readSkillLibraryManifestTreeOnWorker(
      input.directory,
      input.manifestJson,
      input.revision,
    ),
  };
}

export async function prepareSandboxFsPath(
  input: Parameters<typeof resolveSandboxFsPathWithMounts>[0],
) {
  const { resolveSandboxFsPathWithMounts } = await import("../../agents/sandbox/fs-paths.js");
  return resolveSandboxFsPathWithMounts(input);
}

export async function prepareSandboxFsContext(sandbox: SandboxContext) {
  const { resolveSandboxFsPreparation } = await import("../../agents/sandbox/fs-paths.js");
  const {
    workspaceDir,
    agentWorkspaceDir,
    skillsWorkspaceDir,
    readOnlyResourceMounts,
    workspaceAccess,
    containerName,
    containerWorkdir,
    docker,
  } = sandbox;
  return resolveSandboxFsPreparation({
    sandbox: {
      workspaceDir,
      agentWorkspaceDir,
      skillsWorkspaceDir,
      readOnlyResourceMounts,
      workspaceAccess,
      containerName,
      containerWorkdir,
      docker: { binds: docker.binds, tmpfs: docker.tmpfs },
    },
    skillUsagePaths: sandbox.backend?.capabilities?.readOnlyResourceMounts
      ? (sandbox.skillUsagePaths ?? [])
      : [],
  });
}
