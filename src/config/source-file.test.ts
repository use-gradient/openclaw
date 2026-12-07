import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as owned from "../infra/owned-directory-observation.js";
import { createConfigFileAdapter } from "./source-file.js";

vi.mock("../infra/owned-directory-observation.js", () => ({
  observeOwnedDirectory: vi.fn(() => ({ close: vi.fn(), isWatching: () => true })),
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const observeOwnedDirectory = vi.mocked(owned.observeOwnedDirectory);
const adapters = new Set<ReturnType<typeof createConfigFileAdapter>>();

afterEach(async () => {
  await Promise.all([...adapters].map((adapter) => adapter.stop()));
  adapters.clear();
  vi.restoreAllMocks();
  observeOwnedDirectory.mockClear();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function fixture(configName = "openclaw.json") {
  const directory = await fs.realpath(dirs.make("config-observation-"));
  const p = (name: string) => path.join(directory, name);
  const write = (name: string, content = '{"changed":true}') => fs.writeFile(p(name), content);
  await Promise.all([write("openclaw.json", "{}"), write("accepted.json", "{}")]);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"],
  });
  // Samples use real file I/O; collect it so fake-timer steps can wait for each sample.
  const io: Promise<unknown>[] = [];
  const { stat, realpath } = fs;
  const stats = vi.spyOn(fs, "stat").mockImplementation(((...args: Parameters<typeof stat>) => {
    const result = stat(...args);
    io.push(result);
    return result;
  }) as typeof stat);
  vi.spyOn(fs, "realpath").mockImplementation(((...args: Parameters<typeof realpath>) => {
    const result = realpath(...args);
    io.push(result);
    return result;
  }) as typeof realpath);
  const onChange = vi.fn();
  const onReady = vi.fn();
  const log = { warn: vi.fn(), error: vi.fn() };
  const adapter = createConfigFileAdapter({
    path: p(configName),
    includedPaths: [p("accepted.json")],
    onChange,
    onReady,
    log,
  });
  adapters.add(adapter);
  await adapter.start();
  const settle = async (samples = 5) => {
    for (let sample = 0; sample < samples; sample += 1) {
      await vi.advanceTimersByTimeAsync(50);
      while (io.length) {
        await Promise.allSettled(io.splice(0));
        // Yield so the sample's result is applied before the next step.
        await vi.advanceTimersByTimeAsync(0);
      }
    }
  };
  const notify = (filename?: string, event = "rename", watched = directory) => {
    const call = observeOwnedDirectory.mock.calls.findLast(([entry]) => entry === watched);
    call![1](filename, event);
  };
  const expectChanges = async (count: number, filename?: string) => {
    notify(filename);
    await settle();
    expect(onChange).toHaveBeenCalledTimes(count);
  };
  return {
    adapter,
    directory,
    p,
    write,
    onChange,
    onReady,
    log,
    stats,
    settle,
    notify,
    expectChanges,
  };
}

describe("config file observation", () => {
  it("watches config directories without recursion and settles edits, replacement and deletion", async () => {
    const h = await fixture();
    expect(h.onReady).toHaveBeenCalledOnce();
    expect(h.onReady.mock.calls[0]![0]()).toBe(true);
    expect(observeOwnedDirectory).toHaveBeenCalledOnce();
    expect(observeOwnedDirectory).toHaveBeenCalledWith(h.directory, expect.any(Function), {
      recursive: false,
      reconcileIntervalMs: 300_000,
    });

    await h.write("openclaw.json");
    h.notify("openclaw.json", "change");
    const settled = vi.fn();
    const pending = h.adapter.whenSettled().then(settled);
    await h.settle(4);
    expect(h.onChange).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    await h.settle(1);
    await pending;
    expect(h.onChange).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();

    await h.write("accepted.json");
    await h.expectChanges(2, "accepted.json");
    await h.write("atomic.tmp", '{"atomic":true}');
    await fs.rename(h.p("atomic.tmp"), h.p("openclaw.json"));
    await h.expectChanges(3, "openclaw.json");
    // A notification without a content change does not reload.
    await h.expectChanges(3, "openclaw.json");
    await fs.unlink(h.p("accepted.json"));
    await h.expectChanges(4, "accepted.json");
    await h.write("accepted.json", '{"restored":true}');
    await h.expectChanges(5, "accepted.json");
    expect(h.log.warn).not.toHaveBeenCalled();

    const { close } = observeOwnedDirectory.mock.results[0]!.value;
    await h.adapter.stop();
    expect(close).toHaveBeenCalledOnce();
    expect(h.onReady.mock.calls[0]![0]()).toBe(false);
  });

  it("ignores unrelated directory activity until a recovery pass", async () => {
    const h = await fixture();
    await h.write("openclaw.json");
    await h.write("state.sqlite-wal");
    h.stats.mockClear();
    await h.expectChanges(0, "state.sqlite-wal");
    expect(h.stats).not.toHaveBeenCalled();
    // Recovery passes carry no filename and compare every watched file.
    await h.expectChanges(1);
  });

  it("notifies once when the watched set changes and stops watching retired includes", async () => {
    const h = await fixture();
    await h.adapter.observePaths([h.p("candidate.json")]);
    expect(h.onChange).toHaveBeenCalledOnce();
    await h.adapter.observePaths([h.p("candidate.json")]);
    expect(h.onChange).toHaveBeenCalledOnce();
    await h.write("candidate.json", "{}");
    await h.expectChanges(2, "candidate.json");

    await h.adapter.acceptPaths([h.p("candidate.json")]);
    expect(h.onChange).toHaveBeenCalledTimes(3);
    await h.write("accepted.json", '{"retired":true}');
    await h.expectChanges(3, "accepted.json");
    await h.write("candidate.json", '{"accepted":true}');
    await h.expectChanges(4, "candidate.json");
  });

  it("watches the target directory of a symlinked config file", async () => {
    const target = await fs.realpath(dirs.make("config-target-"));
    await fs.writeFile(path.join(target, "real.json"), "{}");
    const h = await fixture("linked.json");
    await fs.symlink(path.join(target, "real.json"), h.p("linked.json"));
    // The link appears after start; its directory event replans the observed directories.
    await h.expectChanges(1, "linked.json");
    expect(observeOwnedDirectory.mock.calls.map(([directory]) => directory)).toEqual([
      h.directory,
      target,
    ]);
    await fs.writeFile(path.join(target, "real.json"), '{"target":true}');
    h.notify("real.json", "change", target);
    await h.settle();
    expect(h.onChange).toHaveBeenCalledTimes(2);
  });

  it("polls instead of watching when polling is requested", async () => {
    vi.stubEnv("CHOKIDAR_USEPOLLING", "1");
    vi.stubEnv("CHOKIDAR_INTERVAL", "250");
    const h = await fixture();
    expect(observeOwnedDirectory).not.toHaveBeenCalled();
    await h.write("openclaw.json");
    await vi.advanceTimersByTimeAsync(200);
    expect(h.onChange).not.toHaveBeenCalled();
    await h.settle(6);
    expect(h.onChange).toHaveBeenCalledOnce();
  });

  it("releases a pending settle join on stop", async () => {
    const h = await fixture();
    await h.write("openclaw.json");
    h.notify("openclaw.json");
    await h.settle(1);
    const settled = vi.fn();
    const pending = h.adapter.whenSettled().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    await h.adapter.stop();
    await pending;
    expect(settled).toHaveBeenCalledOnce();
    expect(h.onChange).not.toHaveBeenCalled();
  });
});
