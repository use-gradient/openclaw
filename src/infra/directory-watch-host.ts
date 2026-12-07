import { EventEmitter } from "node:events";
import fs from "node:fs";
import { MessageChannel, type MessagePort } from "node:worker_threads";

type Listener = (event: string, filename?: string) => void;
export type DirectoryWatch = {
  close(): void;
  /** pathUnavailable is true only when the directory could not be watched at all. */
  on(event: "error", listener: (error: Error, pathUnavailable?: boolean) => void): unknown;
};

/** Non-persistent in-process native directory watch. Registration failures are reported asynchronously. */
export function watchDirectory(
  directoryPath: string,
  listener: Listener,
  recursive = false,
): DirectoryWatch {
  try {
    // Node's Linux recursive fallback accepts missing roots without reporting failure.
    if (recursive) {
      fs.accessSync(directoryPath, fs.constants.R_OK);
    }
    return fs.watch(directoryPath, { persistent: false, recursive }, (event, filename) =>
      listener(event, filename ?? undefined),
    );
  } catch (error) {
    const failed = Object.assign(new EventEmitter(), { close() {} });
    queueMicrotask(() => failed.emit("error", error, true));
    return failed;
  }
}

/** Workers watch in-process now; the channel carries nothing. */
export function createDirectoryWatchChannel(): { port: MessagePort; close(): void } {
  const { port1, port2 } = new MessageChannel();
  return { port: port2, close: () => port1.close() };
}

export function installDirectoryWatchPort(port: MessagePort): void {
  port.close();
}
