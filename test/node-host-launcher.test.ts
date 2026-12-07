import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { build as esbuild } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolveNodeProgramArguments } from "../src/daemon/program-args.js";
import { buildSystemdUnit, parseSystemdExecStart } from "../src/daemon/systemd-unit.js";
import { stageLauncherFixture } from "./helpers/openclaw-launcher-fixture.js";
import { useAutoCleanupTempDirTracker } from "./helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
const processes = new Map<ChildProcessWithoutNullStreams, Promise<unknown>>();
let bootstrapSource: string;
let launcherClientSource: string;

beforeAll(async () => {
  const compile = async (entry: string) => {
    const built = await esbuild({
      bundle: true,
      entryPoints: [path.resolve(entry)],
      external: ["@openclaw/fs-safe", "@openclaw/fs-safe/*"],
      format: "esm",
      platform: "node",
      target: "node24",
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      write: false,
    });
    const output = built.outputFiles[0];
    if (!output) {
      throw new Error(`The ${entry} fixture did not compile.`);
    }
    return output.text;
  };
  [bootstrapSource, launcherClientSource] = await Promise.all([
    compile("src/node-host/launcher-bootstrap.ts"),
    compile("src/node-host/launcher-client.ts"),
  ]);
});

afterEach(async () => {
  await Promise.all(
    [...processes].map(async ([child, closed]) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
      await closed;
    }),
  );
  processes.clear();
});

async function writePackage(root: string, version: string, body: string) {
  await fs.mkdir(root, { recursive: true });
  await stageLauncherFixture(root);
  await fs.writeFile(path.join(root, "dist", "node-host-launcher-bootstrap.js"), bootstrapSource);
  await fs.writeFile(path.join(root, "dist", "launcher-client.js"), launcherClientSource);
  await fs.symlink(
    path.resolve("node_modules"),
    path.join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({
      name: "openclaw",
      type: "module",
      version,
      openclaw: { nodeLauncherTransport: "byte-pipe-v1" },
    }),
  );
  await fs.writeFile(
    path.join(root, "dist", "entry.js"),
    `
import fs from 'node:fs';
import {
  isNodeHostLauncherChild,
  notifyNodeHostLauncherReady,
  requestNodeHostLauncherBootstrap,
  setNodeHostLauncherRestartArguments,
} from './launcher-client.js';
const version = ${JSON.stringify(version)};
const report = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const ready = () => notifyNodeHostLauncherReady(version);
${body}
`,
  );
  return root;
}

async function fixture(body = "throw new Error('the launcher child must own the run');") {
  const root = temporary.make("node-launcher-");
  const base = await writePackage(path.join(root, "base"), "2026.9.1", body);
  const stateDir = path.join(root, "state");
  const run = (env: NodeJS.ProcessEnv = {}, args = ["node", "run"], execArgv: string[] = []) =>
    runProgram(
      base,
      stateDir,
      [process.execPath, ...execArgv, path.join(base, "openclaw.mjs"), ...args],
      env,
    );
  return { root, base, stateDir, run };
}

function runProgram(
  base: string,
  stateDir: string,
  programArguments: string[],
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const [command, ...args] = programArguments;
  if (!command) {
    throw new Error("The service definition did not contain an executable.");
  }
  const child = spawn(command, args, {
    cwd: base,
    env: {
      ...process.env,
      HOME: path.join(stateDir, "home"),
      OPENCLAW_CONFIG_PATH: undefined,
      OPENCLAW_CONTAINER: undefined,
      OPENCLAW_HOME: undefined,
      OPENCLAW_PROFILE: undefined,
      OPENCLAW_STATE_DIR: stateDir,
      NODE_COMPILE_CACHE: undefined,
      ...extraEnv,
    },
    stdio: "pipe",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  processes.set(child, done);
  return { child, done, output: () => stdout };
}

it.each(["commit", "disconnect"])(
  "keeps a resumed node unstarted until its launcher %s",
  async (handoff) => {
    const staged = await fixture("report({ entered: true });");
    const child = spawn(
      process.execPath,
      [
        path.join(staged.base, "openclaw.mjs"),
        "--openclaw-node-host-resume-child",
        "device-test",
        "node",
        "run",
        "--ephemeral",
        "--resume-device",
        "device-test",
      ],
      {
        cwd: staged.base,
        env: {
          ...process.env,
          HOME: staged.root,
          OPENCLAW_STATE_DIR: staged.stateDir,
          NODE_DISABLE_COMPILE_CACHE: "1",
        },
        stdio: ["pipe", "pipe", "pipe", "ipc"],
      },
    );
    let output = "";
    let stderr = "";
    assert(child.stderr);
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    assert(child.stdout);
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    // Locally disconnecting IPC need not emit the aggregate child "close" event.
    const exited = once(child, "exit");
    const joined = Promise.all([exited, finished(child.stdout), finished(child.stderr)]);
    try {
      const ready = await Promise.race([
        once(child, "message").then(([message]) => message),
        exited.then(([code]) => ({ exitedBeforeHandoff: code })),
      ]);
      expect(ready, stderr).toEqual({
        type: "openclaw.node.resume-ready",
        deviceId: "device-test",
      });
      expect(output).toBe("");
      if (handoff === "commit") {
        child.send({ type: "openclaw.node.resume-commit", deviceId: "device-test" });
      } else {
        child.disconnect();
      }
      const [[code]] = await joined;
      expect(code).toBe(handoff === "commit" ? 0 : 1);
      expect(output).toBe(handoff === "commit" ? '{"entered":true}\n' : "");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await joined;
    }
  },
);

async function completed(process: ReturnType<typeof runProgram>, code = 0) {
  const result = await process.done;
  expect(result.code, result.stderr).toBe(code);
  return result;
}

describe("node launcher", () => {
  it("acknowledges large bootstrap data using the supported transport", async () => {
    // Windows keeps legacy IPC and has a smaller per-variable environment limit.
    const payloadSize = process.platform === "win32" ? 8000 : 80000;
    const f = await fixture(`
if (!process.env.TEST_BOOTSTRAPPED) {
  await requestNodeHostLauncherBootstrap({execArgv: [], env: {...process.env, TEST_BOOTSTRAPPED:'1', TEST_LARGE:'x'.repeat(${payloadSize})}});
  process.exit(0);
}
await ready();
report({nativeIPC: typeof process.send === 'function', length: process.env.TEST_LARGE.length});
`);
    const result = await f.run().done;
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({
      nativeIPC: process.platform === "win32" || Boolean(process.versions.bun),
      length: payloadSize,
    });
  });

  it.skipIf(process.platform === "win32" || Boolean(process.versions.bun))(
    "fails closed when a launcher frame exceeds its bound",
    async () => {
      const f = await fixture(`
const channel = process[Symbol.for('openclaw.node-host.launcher-channel')];
const header = Buffer.alloc(4); header.writeUInt32BE(1024 * 1024 + 1);
channel.stream.write(header);
channel.ref();
`);
      const result = await f.run().done;
      expect(result.signal).toBe("SIGTERM");
      expect(result.stdout).toBe("");
    },
  );

  it("runs the stored node service command through a live launcher parent", async () => {
    const f = await fixture(`
await ready();
report({pid: process.pid, parentPid: process.ppid, launcherChild: isNodeHostLauncherChild(), argv: process.argv.slice(2)});
process.exit(0);
`);
    const legacyEntrypoint = path.join(f.base, "dist", "index.js");
    await fs.writeFile(legacyEntrypoint, "await import('./entry.js');\n");
    const command = await resolveNodeProgramArguments({
      cliEntrypoint: legacyEntrypoint,
      host: "127.0.0.1",
      port: 18789,
      runtime: "node",
      runtimePath: process.execPath,
    });
    const definitionPath = path.join(f.root, "openclaw-node.service");
    await fs.writeFile(definitionPath, buildSystemdUnit(command));
    const definition = await fs.readFile(definitionPath, "utf8");
    const execStart = definition.split("\n").find((line) => line.startsWith("ExecStart="));
    expect(execStart).toBeDefined();
    const storedArguments = parseSystemdExecStart(execStart!.slice("ExecStart=".length));
    const service = runProgram(f.base, f.stateDir, storedArguments);
    const result = await completed(service);
    const child = JSON.parse(result.stdout.trim());
    expect(child).toMatchObject({
      parentPid: service.child.pid,
      launcherChild: true,
      argv: ["node", "run", "--host", "127.0.0.1", "--port", "18789"],
    });
    expect(child.pid).not.toBe(service.child.pid);
  });
});
