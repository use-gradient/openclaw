import type {
  WorkerTaskChannel,
  WorkerTaskControl,
  WorkerTaskHandler,
} from "@openclaw/worker-runtime/worker";
import type { OwnedWorkerTaskOptions, WorkerTaskInput } from "./worker-task-pool.types.js";

export type InProcessTask<Output> = {
  result: Promise<Output>;
  close(options?: { retire?: true }): Promise<void>;
};

/**
 * Run a worker task handler on this thread. SQLite reads are synchronous, so the
 * handler's host channel becomes direct calls into the caller's callbacks.
 */
export function startInProcessTask<Input, Output>(
  handler: WorkerTaskHandler<Output, Input>,
  input: WorkerTaskInput<Input>,
  options: Pick<
    OwnedWorkerTaskOptions<Input>,
    "signal" | "onRequest" | "onRequestSync" | "onNotification"
  > = {},
): InProcessTask<Output> {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const context = { signal, yieldSignal: new AbortController().signal };
  const channel: WorkerTaskChannel = {
    consumeInput: () => {},
    notify: (value) => options.onNotification?.(value),
    request: async (value) => {
      signal.throwIfAborted();
      const response = options.onRequest
        ? await options.onRequest(value, context)
        : options.onRequestSync
          ? options.onRequestSync(value, context)
          : undefined;
      if (!response) {
        throw new Error("In-process task has no host request handler");
      }
      response.onConsumed?.();
      return { input: response.input, consumed: () => {} };
    },
  };
  const control: WorkerTaskControl = {
    signal,
    runNativeSection: async (operation) => await operation(),
    throwIfCancelled: () => signal.throwIfAborted(),
  };
  const result = (async () => {
    signal.throwIfAborted();
    const value =
      typeof input === "function" ? await (input as () => Input | Promise<Input>)() : input;
    signal.throwIfAborted();
    return await handler(value, channel, control);
  })();
  return {
    result,
    close: async () => {
      controller.abort(new Error("In-process task closed"));
      await result.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}
