import fs from "node:fs/promises";
import nodePath from "node:path";
import {
  FS_RECONCILE_MS,
  resolveFsObservationIntervalMs,
  resolveFsObservationMode,
} from "../infra/fs-observation-mode.js";
import { observeOwnedDirectory } from "../infra/owned-directory-observation.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";

// Config parsing waits until watched file metadata is unchanged for this long.
const STABLE_MS = 200;
const SAMPLE_MS = 50;

/**
 * Watches the config file and its included files. Directory notifications (or polling when
 * CHOKIDAR_USEPOLLING is set) trigger a stat comparison against the last accepted state;
 * a difference that stays unchanged for 200ms calls onChange once.
 */
export function createConfigFileAdapter(opts: {
  path: string;
  includedPaths?: readonly string[];
  onChange: () => void;
  onReady?: (isCurrent: () => boolean) => void;
  log: { warn: (message: string) => void; error: (message: string) => void };
}) {
  let started = false;
  let stopped = false;
  let acceptedPaths = [...(opts.includedPaths ?? [])];
  const normalizePaths = (paths: readonly string[]) =>
    new Set([opts.path, ...paths].map((entry) => nodePath.resolve(entry)));
  let watchedPaths = normalizePaths(acceptedPaths);
  const pollMs =
    resolveFsObservationMode() === "poll" ? resolveFsObservationIntervalMs() : undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  // Each watched directory reacts only to the names of watched files or their symlink targets.
  const directories = new Map<string, { names: Set<string>; close(): void }>();
  let baseline: string | undefined;
  let candidate: { state: string; since: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let again = false;
  let settlement: Deferred | undefined;
  let sampling = Promise.resolve("");

  const settle = () => {
    settlement?.resolve();
    settlement = undefined;
  };

  const observe = (names: Map<string, Set<string>>) => {
    for (const [directory, entry] of directories) {
      if (!names.has(directory)) {
        entry.close();
        directories.delete(directory);
      }
    }
    for (const [directory, selected] of names) {
      const existing = directories.get(directory);
      if (existing) {
        existing.names = selected;
        continue;
      }
      const entry: { names: Set<string>; close(): void } = {
        names: selected,
        ...observeOwnedDirectory(
          directory,
          (filename) => {
            // Recovery passes and ancestor activity arrive without a filename.
            if (filename === undefined || entry.names.has(filename)) {
              dirty();
            }
          },
          { recursive: false, reconcileIntervalMs: FS_RECONCILE_MS },
        ),
      };
      directories.set(directory, entry);
    }
  };

  const read = async (): Promise<string> => {
    const names = new Map<string, Set<string>>();
    const note = (file: string) => {
      const directory = nodePath.dirname(file);
      const selected = names.get(directory) ?? new Set([nodePath.basename(directory)]);
      names.set(directory, selected.add(nodePath.basename(file)));
    };
    const states = await Promise.all(
      [...watchedPaths].map(async (file) => {
        note(file);
        try {
          const [stat, real] = await Promise.all([fs.stat(file), fs.realpath(file)]);
          note(real);
          return [file, `${stat.ino}:${stat.size}:${stat.mtimeMs}`];
        } catch {
          return [file, "missing"];
        }
      }),
    );
    if (!stopped && pollMs === undefined) {
      observe(names);
    }
    return JSON.stringify(states);
  };
  // One sample at a time, so directory subscriptions follow the latest path set.
  const sample = () => (sampling = sampling.then(read));

  const check = async () => {
    timer = undefined;
    checking = true;
    again = false;
    try {
      const state = await sample();
      if (stopped) {
        return;
      }
      if (state === baseline) {
        candidate = undefined;
      } else if (candidate?.state !== state) {
        candidate = { state, since: performance.now() };
      } else if (performance.now() - candidate.since >= STABLE_MS) {
        baseline = state;
        candidate = undefined;
        opts.onChange();
      }
    } catch (error) {
      opts.log.warn(`config file change check failed: ${String(error)}`);
    } finally {
      checking = false;
      if (candidate || again) {
        dirty();
      } else {
        settle();
      }
    }
  };

  function dirty() {
    if (stopped || baseline === undefined) {
      return;
    }
    if (checking) {
      again = true;
      return;
    }
    timer ??= setTimeout(() => void check(), SAMPLE_MS);
  }

  const reconcilePaths = async (paths: readonly string[]) => {
    const nextPaths = normalizePaths(paths);
    if (
      nextPaths.size === watchedPaths.size &&
      [...nextPaths].every((path) => watchedPaths.has(path))
    ) {
      return;
    }
    watchedPaths = nextPaths;
    if (!started) {
      return;
    }
    // A newly selected file may have changed before it was watched.
    const state = await sample();
    if (!stopped) {
      baseline = state;
      opts.onChange();
    }
  };

  return {
    start: async () => {
      if (started || stopped) {
        return;
      }
      started = true;
      const state = await sample();
      if (stopped) {
        return;
      }
      baseline = state;
      if (pollMs !== undefined) {
        pollTimer = setInterval(dirty, pollMs);
        pollTimer.unref();
      }
      opts.onReady?.(() => !stopped);
    },
    whenSettled: (): Promise<void> =>
      stopped || (!timer && !checking && !candidate)
        ? Promise.resolve()
        : (settlement ??= createDeferredCore()).promise,
    observePaths: (paths: readonly string[]) => reconcilePaths([...acceptedPaths, ...paths]),
    acceptPaths: (paths: readonly string[]) => {
      acceptedPaths = [...paths];
      return reconcilePaths(acceptedPaths);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(pollTimer);
      for (const entry of directories.values()) {
        entry.close();
      }
      directories.clear();
      settle();
      await sampling;
    },
    status: () => "active" as const,
  };
}
