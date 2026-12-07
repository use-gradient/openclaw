import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_IMAGE_BYTES } from "@openclaw/media-core/constants";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { isMissingPathError } from "../infra/errors.js";
import { ATTACHMENT_OFFLOAD_THRESHOLD_BYTES } from "../media/attachment-processor.runtime.js";
import { encodePngRgb } from "../media/png-encode.js";
import * as mediaStore from "../media/store.js";
import { isRpcSourceExecuting } from "../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { createAgentDedupeLifecycle } from "./agent-turn/agent-dedupe-lifecycle.js";
import {
  holdExecution,
  installAgentAuthorityProofFixture,
  reach,
  type Response,
} from "./server.agent-runtime-authority-proof.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { agentCommandMock } from "./test-helpers.js";

async function inboundMediaFiles(): Promise<string[]> {
  try {
    return (await fs.readdir(path.join(mediaStore.getMediaDir(), "inbound"))).toSorted();
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
}

const fixture = installAgentAuthorityProofFixture();
