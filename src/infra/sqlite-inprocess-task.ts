import { WorkerTaskError } from "@openclaw/worker-runtime";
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
    "signal" | "onRequest" | "onRequestSync" | "onNotification" | "timeoutMs"
  > = {},
): InProcessTask<Output> {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  // A task keeps the pool's deadline: past it, the task aborts and rejects as a timeout.
  const { timeoutMs } = options;
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  let expire: ((error: WorkerTaskError) => void) | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    expire = reject;
  });
  void expired.catch(() => undefined);
  const timeOut = () => {
    const error = new WorkerTaskError(`In-process task timed out after ${timeoutMs}ms`, "timeout");
    controller.abort(error);
    expire?.(error);
  };
  const assertBeforeDeadline = () => {
    if (deadline !== undefined && performance.now() >= deadline) {
      timeOut();
    }
    signal.throwIfAborted();
  };
  const timer = timeoutMs === undefined ? undefined : setTimeout(timeOut, timeoutMs);
  timer?.unref();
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
      assertBeforeDeadline();
      response.onConsumed?.();
      return { input: response.input, consumed: () => {} };
    },
  };
  const control: WorkerTaskControl = {
    signal,
    runNativeSection: async (operation) => await operation(),
    throwIfCancelled: () => signal.throwIfAborted(),
  };
  const run = (async () => {
    signal.throwIfAborted();
    const value =
      typeof input === "function" ? await (input as () => Input | Promise<Input>)() : input;
    signal.throwIfAborted();
    const output = await handler(value, channel, control);
    assertBeforeDeadline();
    return output;
  })();
  const result = (deadline === undefined ? run : Promise.race([run, expired])).finally(() =>
    clearTimeout(timer),
  );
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

function settledOperation(promise: Promise<void>) {
  let outcome:
    | { status: "pending" }
    | { status: "fulfilled"; value: void }
    | { status: "rejected"; error: unknown } = { status: "pending" };
  promise.then(
    () => {
      outcome = { status: "fulfilled", value: undefined };
    },
    (error: unknown) => {
      outcome = { status: "rejected", error };
    },
  );
  void promise.catch(() => undefined);
  return { result: promise, read: () => outcome, service: () => {} };
}

/**
 * A worker-task-pool-shaped owner that runs its handler on this thread. Existing lanes keep
 * their admission and resource bookkeeping; no isolate is ever created.
 */
export function createInProcessTaskPool<Input, Output>(
  handler: WorkerTaskHandler<Output, Input>,
  options: {
    closeResource?: (key?: string) => void | Promise<void>;
    releaseRetainedResources?: () => void | Promise<void>;
    validateResult?: (value: Output) => void;
  } = {},
) {
  let closed = false;
  let active = 0;
  const running = new Set<InProcessTask<Output>>();
  const start = (
    input: WorkerTaskInput<Input>,
    taskOptions: Parameters<typeof startInProcessTask<Input, Output>>[2] = {},
  ): InProcessTask<Output> => {
    if (closed) {
      const error = new Error("In-process task pool is closed");
      return { result: Promise.reject(error), close: async () => {} };
    }
    active += 1;
    const task = startInProcessTask(handler, input, taskOptions);
    const result = task.result.then((value) => {
      options.validateResult?.(value);
      return value;
    });
    void result
      .finally(() => {
        active -= 1;
      })
      .catch(() => undefined);
    return { result, close: task.close };
  };
  // Rotation retires running work and resources, as replacing a worker did.
  const release = async () => {
    await Promise.allSettled([...running].map((task) => task.close()));
    await options.releaseRetainedResources?.();
  };
  return {
    run: (input: WorkerTaskInput<Input>, taskOptions?: OwnedWorkerTaskOptions<Input>) =>
      start(input, taskOptions).result,
    runTask: (input: WorkerTaskInput<Input>, taskOptions?: OwnedWorkerTaskOptions<Input>) =>
      start(input, taskOptions),
    startTask: (input: WorkerTaskInput<Input>, taskOptions?: OwnedWorkerTaskOptions<Input>) => {
      const task = start(input, taskOptions);
      let outcome:
        | { status: "pending" }
        | { status: "fulfilled"; value: Output }
        | { status: "rejected"; error: unknown } = { status: "pending" };
      task.result.then(
        (value) => {
          outcome = { status: "fulfilled", value };
        },
        (error: unknown) => {
          outcome = { status: "rejected", error };
        },
      );
      void task.result.catch(() => undefined);
      return {
        result: task.result,
        read: () => outcome,
        service: () => {},
        release: () => settledOperation(task.close()),
      };
    },
    closeResources: (key?: string) => Promise.resolve(options.closeResource?.(key)),
    startCloseResources: (key?: string) =>
      settledOperation(Promise.resolve(options.closeResource?.(key))),
    rotate: release,
    startRotate: () => settledOperation(release()),
    getSnapshot: () => ({
      maxWorkers: 1,
      workers: 0,
      workersCreated: 0,
      activeTasks: active,
      pendingTasks: 0,
    }),
    get isClosed() {
      return closed;
    },
    close: async () => {
      closed = true;
      await release();
    },
  };
}

export type InProcessTaskPool<Input, Output> = ReturnType<
  typeof createInProcessTaskPool<Input, Output>
>;
