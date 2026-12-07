import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  errorShape,
  type ProjectRecord,
  validateProjectsAddParams,
  validateProjectsListParams,
  validateProjectsCheckoutOptionsParams,
  validateProjectsRegisterParams,
  validateProjectsSearchRemoteParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  resolveConfiguredGitHubApiBaseUrl,
  resolveConfiguredGitHubHost,
} from "../../agents/github-host.js";
import { readCachedNativeGitHubToken } from "../../agents/github-read-identity.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { ProjectCloneError } from "../../projects/project-clone-runtime.js";
import { materializeProjectClone } from "../../projects/project-clone.js";
import { parseProjectGitUrl } from "../../projects/project-git-url.js";
import {
  listProjectRegistry,
  ProjectCheckoutError,
  registerProjectRegistry,
} from "../../projects/project-registry.js";
import { isTrustedSecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import {
  prepareCurrentUserProfileAliases,
  UserProfileDisclosureChangedError,
} from "../../state/user-profile-reads.js";
import { configuredDefaultRepository } from "../configured-default-repository.js";
import {
  CONTROL_UI_GITHUB_CREDENTIAL_UNAVAILABLE_MESSAGE,
  gitHubPublicApi,
  githubApiToken,
} from "../github-public-api.js";
import {
  WRITE_SCOPE,
  authorizeOperatorScopesForMethod,
  authorizeOperatorScopesForRequiredScope,
} from "../method-scopes.js";
import { authorizeGatewaySessionCreation, resolveCreatorSandbox } from "../operator-role-policy.js";
import { filterProjectsForRequester, projectRequesterForClient } from "../project-access.js";
import { searchRemoteProjects } from "../project-github-search.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { resolveSessionCreateAgentId } from "../session-request-agent.js";
import {
  getSessionRowProjection,
  requireSessionRowProjection,
} from "../session-row-projection-access.js";
import { startProjectsListDiagnostics } from "./projects-list-diagnostics.js";
import { listObservedProjects, sanitizeProjectRecord } from "./projects-observed.js";
import { listProjectRecents } from "./projects-recents.js";
import {
  assertMemoryProjectStoresCurrent,
  loadProjectRecentCandidates,
  loadProjectSessionStore,
  ProjectListingChangedError,
  readMemoryProjectStores,
} from "./projects-session-store.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

// Config republications are rare; repeated races mean the caller should try again later.
const PROJECTS_LIST_ATTEMPTS = 3;

function projectCheckoutError(error: unknown) {
  return errorShape(
    error instanceof ProjectCheckoutError ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
    formatErrorMessage(error),
  );
}

export const projectsHandlers: GatewayRequestHandlers = {
  "projects.list": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateProjectsListParams, "projects.list", respond)) {
      return;
    }
    const diagnostics = startProjectsListDiagnostics(context);
    // Each attempt binds one config publication; a race restarts the read instead of failing it.
    const list = async () => {
      const cfg = context.getRuntimeConfig();
      const defaultRepository = configuredDefaultRepository(cfg);
      const requesterProfileId = client?.authenticatedUserProfile?.profileId;
      const requesterUserId = client?.authenticatedUserId;
      const assertCurrent = () => {
        if (
          client?.authenticatedUserProfile?.profileId !== requesterProfileId ||
          client?.authenticatedUserId !== requesterUserId ||
          context.getRuntimeConfig() !== cfg
        ) {
          throw new ProjectListingChangedError();
        }
      };
      const memoryStores = readMemoryProjectStores(assertCurrent);
      const assertMemoryCurrent = (keys: ReadonlySet<string>) =>
        assertMemoryProjectStoresCurrent(memoryStores, keys, assertCurrent);
      // Restricted roles only discover projects they could open (public-only by default).
      const registryProjects = await filterProjectsForRequester(
        cfg,
        await listProjectRegistry(cfg),
        projectRequesterForClient(client, cfg),
      );
      diagnostics?.mark("sessions");
      const githubHost = resolveConfiguredGitHubHost(cfg);
      const projects = registryProjects.map((project) => {
        // The registry already owns discovery. Project identity never grants repository access.
        const repository = project.originUrl
          ? parseProjectGitUrl(project.originUrl, githubHost)
          : null;
        return {
          ...sanitizeProjectRecord(project),
          ...(repository
            ? { repositoryIdentity: new URL(repository.url).pathname.slice(1, -4) }
            : {}),
        };
      });
      const canWrite = () =>
        authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, client?.connect.scopes ?? []).allowed;
      let store: Record<string, SessionEntry> = {};
      let projection: ReturnType<typeof getSessionRowProjection>;
      let sessions: ReturnType<typeof loadProjectSessionStore> | undefined;
      let observedProjects: Awaited<ReturnType<typeof listObservedProjects>> | undefined;
      if (client?.authenticatedUserProfile?.profileId || (params.includeObserved && canWrite())) {
        projection = requireSessionRowProjection(context);
      }
      if (params.includeObserved && canWrite() && projection) {
        do {
          await projection.prepareSelection({ metadataOnly: true });
        } while (projection.needsSelectionPreparation({ metadataOnly: true }));
        await projection.prepareMembership();
        if (getSessionRowProjection(context) !== projection || projection.state.cfg !== cfg) {
          throw new ProjectListingChangedError();
        }
        sessions = loadProjectSessionStore(projection, memoryStores);
        store = sessions.store;
      }
      if (params.includeObserved && canWrite()) {
        observedProjects = await listObservedProjects(
          context,
          client,
          store,
          diagnostics,
          sessions?.readMembership,
        );
      }
      diagnostics?.mark("recents");
      const profileId = client?.authenticatedUserProfile?.profileId;
      const recentProfile = profileId
        ? await prepareCurrentUserProfileAliases(profileId)
        : undefined;
      const recentSessions = new Set<string>();
      const recentCandidates =
        recentProfile && projection
          ? await loadProjectRecentCandidates(projection, memoryStores, recentProfile.aliases)
          : undefined;
      const recents = recentCandidates
        ? await listProjectRecents(recentCandidates.candidates, registryProjects, recentSessions)
        : undefined;
      recentProfile?.assertCurrent();
      diagnostics?.mark("response");
      const writable = canWrite();
      const canCreate = authorizeOperatorScopesForMethod(
        "sessions.create",
        client?.connect.scopes ?? [],
      ).allowed;
      if (
        projection &&
        (getSessionRowProjection(context) !== projection || projection.state.cfg !== cfg)
      ) {
        throw new ProjectListingChangedError();
      }
      recentCandidates?.assertCurrent(recentSessions);
      if (writable && observedProjects) {
        sessions?.assertCurrent(observedProjects.usedSessions);
        observedProjects.assertCurrent();
      }
      assertMemoryCurrent(
        new Set([
          ...recentSessions,
          ...(writable && observedProjects ? observedProjects.usedSessions : []),
        ]),
      );
      // Read-safe identity describes only already discoverable projects. Host paths, origins,
      // folders, and observed checkouts remain write-scoped placement details.
      respond(
        true,
        {
          projects: writable
            ? projects
            : projects.map(({ id, displayName, source, agentId, repositoryIdentity }) => {
                const record: ProjectRecord = { id, displayName, source };
                if (agentId) {
                  record.agentId = agentId;
                }
                if (repositoryIdentity) {
                  record.repositoryIdentity = repositoryIdentity;
                }
                return record;
              }),
          ...(canCreate ? { githubHost: resolveConfiguredGitHubHost(cfg) } : {}),
          // The default repository opens through projectGitUrl, an operator.write capability.
          ...(defaultRepository && writable ? { defaultRepository } : {}),
          ...(recents
            ? {
                recents: writable ? recents : recents.filter((recent) => recent.kind === "project"),
              }
            : {}),
          ...(writable && observedProjects ? { observedProjects: observedProjects.projects } : {}),
        },
        undefined,
      );
    };
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await list();
          return;
        } catch (error) {
          // Profile merges fence recents the same way listing guards fence sessions.
          const changed =
            error instanceof ProjectListingChangedError ||
            error instanceof UserProfileDisclosureChangedError;
          if (!changed) {
            throw error;
          }
          if (attempt >= PROJECTS_LIST_ATTEMPTS) {
            throw new ProjectListingChangedError();
          }
        }
      }
    } catch (error) {
      respond(
        false,
        undefined,
        error instanceof ProjectListingChangedError
          ? errorShape(ErrorCodes.UNAVAILABLE, error.message, { retryable: true })
          : errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error)),
      );
    } finally {
      diagnostics?.finish();
    }
  },
  "projects.checkoutOptions": defineValidatedGatewayHandler(
    "projects.checkoutOptions",
    validateProjectsCheckoutOptionsParams,
    async ({ params, respond, context, client, signal, hasCurrentClientAuthority }) => {
      const cfg = context.getRuntimeConfig();
      const profileId = client?.authenticatedUserProfile?.profileId;
      const selected = resolveSessionCreateAgentId(cfg, { agentId: params.agentId });
      if (!selected.ok) {
        respond(false, undefined, selected.error);
        return;
      }
      const assertCurrent = () => {
        signal?.throwIfAborted();
        if (
          hasCurrentClientAuthority?.() === false ||
          context.getRuntimeConfig() !== cfg ||
          client?.authenticatedUserProfile?.profileId !== profileId
        ) {
          throw new Error("Project access changed; select the project again.");
        }
      };
      const denied = authorizeGatewaySessionCreation({ cfg, agentId: selected.agentId, client });
      if (denied) {
        respond(false, undefined, denied);
        return;
      }
      assertCurrent();
      const { resolveSessionProjectCheckoutOptions } = await import("../session-project-source.js");
      const options = await resolveSessionProjectCheckoutOptions({
        cfg,
        projectId: params.projectId,
        targetAgentId: selected.agentId,
        requester: projectRequesterForClient(client, cfg),
        resolveSandboxRequired: () =>
          resolveCreatorSandbox(cfg, resolveOperatorSessionCreation(client)) === "required",
        assertCurrent,
        signal,
      });
      assertCurrent();
      const currentDenial = authorizeGatewaySessionCreation({
        cfg,
        agentId: selected.agentId,
        client,
      });
      if (currentDenial) {
        respond(false, undefined, currentDenial);
        return;
      }
      const canCreate = authorizeOperatorScopesForMethod(
        "sessions.create",
        client?.connect.scopes ?? [],
      ).allowed;
      respond(
        true,
        {
          current: canCreate && options.current,
          worktree: canCreate && options.worktree,
          ...(canCreate && options.refreshing ? { refreshing: true } : {}),
        },
        undefined,
      );
    },
    () =>
      errorShape(
        ErrorCodes.UNAVAILABLE,
        "Checkout availability could not be checked. Select the project again.",
      ),
  ),
  "projects.register": defineValidatedGatewayHandler(
    "projects.register",
    validateProjectsRegisterParams,
    async ({ params, respond }) => {
      respond(
        true,
        sanitizeProjectRecord(
          await registerProjectRegistry({ path: params.path, name: params.name }),
        ),
        undefined,
      );
    },
    projectCheckoutError,
  ),
  "projects.add": defineValidatedGatewayHandler(
    "projects.add",
    validateProjectsAddParams,
    async ({ params, respond, context, signal }) => {
      const cfg = context.getRuntimeConfig();
      respond(
        true,
        await materializeProjectClone(
          { cfg, gitUrl: params.gitUrl, name: params.name },
          { signal, token: githubApiToken(process.env, cfg) },
        ),
        undefined,
      );
    },
    (error) => {
      const failure = isTrustedSecretSurfaceUnavailableError(error)
        ? { cause: "auth_required", message: CONTROL_UI_GITHUB_CREDENTIAL_UNAVAILABLE_MESSAGE }
        : error instanceof ProjectCloneError
          ? { cause: error.failure, message: error.message }
          : undefined;
      return failure
        ? errorShape(
            failure.cause === "invalid_url" ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
            failure.message,
            {
              details: {
                code: GatewayErrorDetailCodes.PROJECT_CLONE_FAILED,
                cause: failure.cause,
              },
              retryable: failure.cause === "network" || failure.cause === "clone_failed",
            },
          )
        : errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
    },
  ),
  "projects.searchRemote": defineValidatedGatewayHandler(
    "projects.searchRemote",
    validateProjectsSearchRemoteParams,
    async ({ params, respond, context, signal }) => {
      const cfg = context.getRuntimeConfig();
      const host = resolveConfiguredGitHubHost(cfg);
      const apiBaseUrl = resolveConfiguredGitHubApiBaseUrl(cfg);
      const assertCurrent = () => {
        signal?.throwIfAborted();
      };
      assertCurrent();
      const nativeToken =
        cfg.gateway?.projects?.nativeGitHubSearch === true
          ? await readCachedNativeGitHubToken(process.env)
          : undefined;
      assertCurrent();
      const result = await searchRemoteProjects(params.query, {
        assertCurrent,
        trackExecution: (run) => context.trackExecution(run),
        signal,
        host,
        apiBaseUrl,
        ...(cfg.gateway?.projects?.nativeGitHubSearch === true ? { token: nativeToken ?? "" } : {}),
      });
      assertCurrent();
      respond(true, result, undefined);
    },
    (error) => {
      const { message, ...details } =
        error instanceof gitHubPublicApi.ControlUiGitHubError ||
        isTrustedSecretSurfaceUnavailableError(error)
          ? gitHubPublicApi.formatControlUiGitHubPreviewError(error)
          : { message: "GitHub project search is unavailable. Retry shortly.", retryable: true };
      return errorShape(ErrorCodes.UNAVAILABLE, message, details);
    },
  ),
};
