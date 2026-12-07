import "../test-utils/prepare-compiled-subprocesses.js";
import { createApiRegistry, createLlmRuntime, getAiTransportHost } from "@openclaw/ai";
import { defaultApiRegistry } from "@openclaw/ai/internal/runtime";
import type { StreamFunction } from "@openclaw/llm-core";
import { expect, it, vi } from "vitest";
import { formatUserFacingAssistantErrorText } from "../agents/embedded-agent-helpers/error-text.js";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../agents/test-helpers/provider-model-fixture.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { bindModelLlmRuntime } from "./model-runtime-binding.js";
import { stream, streamSimple } from "./stream.js";
import { createAssistantMessageEventStream } from "./utils/event-stream.js";

it("retains the default OpenAI Responses adapter when the stream facade is evaluated again", async () => {
  const adapter = defaultApiRegistry.getApiProvider("openai-responses");
  expect(adapter).toBeDefined();
  // A file URL with a query evaluates a second module instance through Vitest's shards.
  const duplicate: unknown = await import(
    /* @vite-ignore */ new URL("./stream.ts?duplicate-plugin-graph", import.meta.url).href
  );
  expect(duplicate).toHaveProperty("streamSimple", expect.any(Function));
  expect(duplicate).not.toHaveProperty("streamSimple", streamSimple);
  expect(defaultApiRegistry.getApiProvider("openai-responses")).toBe(adapter);
});
