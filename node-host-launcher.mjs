// The node supervisor must select its runtime before importing config or SQLite.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, fstatSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveOpenClawCliInvocation } from "./cli-invocation.mjs";

const CHILD_ARGUMENT = "--openclaw-node-host-child";
const RESUME_CHILD_ARGUMENT = "--openclaw-node-host-resume-child";
const PIPE_CHILD_ARGUMENT = "--openclaw-node-host-pipe-child";
const CHANNEL_MARKER = Symbol.for("openclaw.node-host.launcher-channel");
const CHILD_MARKER = Symbol.for("openclaw.node-host.launcher-child");
const ROOT_VALUE_FLAGS = new Set(["--profile", "--log-level", "--container"]);
const ROOT_BOOLEAN_FLAGS = new Set(["--dev", "--no-color"]);
const normalize = (value) => {
  const trimmed = value?.trim();
  return trimmed && trimmed !== "undefined" && trimmed !== "null" ? trimmed : undefined;
};

// This protocol carries JSON messages only. Ordinary stream reads cannot import
// SCM_RIGHTS descriptors; no Node IPC API or global process method is patched.
class LauncherMessageChannel extends EventEmitter {
  connected = true;
  pending = Buffer.alloc(0);
  writes = 0;

  constructor(stream) {
    super();
    this.stream = stream;
    const disconnected = () => {
      if (!this.connected) {
        return;
      }
      this.connected = false;
      this.emit("disconnect");
    };
    stream.on("error", disconnected);
    stream.on("close", disconnected);
    stream.on("end", () => stream.destroy());
    stream.on("data", (chunk) => {
      this.pending = Buffer.concat([this.pending, chunk]);
      try {
        while (this.pending.length >= 4) {
          const size = this.pending.readUInt32BE(0);
          if (size === 0 || size > 1024 * 1024) {
            throw new Error("Invalid node launcher frame size.");
          }
          if (this.pending.length < size + 4) {
            break;
          }
          const message = JSON.parse(this.pending.subarray(4, size + 4).toString("utf8"));
          this.pending = this.pending.subarray(size + 4);
          this.emit("message", message);
        }
      } catch (error) {
        stream.destroy(error);
      }
    });
  }

  send(message, callback) {
    try {
      if (!this.connected) {
        throw new Error("The node launcher channel is closed.");
      }
      const bytes = Buffer.from(JSON.stringify(message));
      if (
        bytes.length > 1024 * 1024 ||
        this.writes >= 256 ||
        this.stream.writableLength + bytes.length + 4 > 4 * 1024 * 1024
      ) {
        throw new Error("The node launcher channel capacity was exceeded.");
      }
      const frame = Buffer.allocUnsafe(bytes.length + 4);
      frame.writeUInt32BE(bytes.length);
      bytes.copy(frame, 4);
      this.writes++;
      this.stream.write(frame, (error) => {
        this.writes--;
        callback(error);
      });
    } catch (error) {
      queueMicrotask(() => callback(error));
    }
  }

  ref() {
    this.stream.ref();
  }
  unref() {
    this.stream.unref();
  }
}

function parseInvocation(args, env) {
  const words = [];
  const rootArgs = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      break;
    }
    if (["--help", "-h", "--version", "-V", "-v"].includes(arg)) {
      return null;
    }
    if (arg === "--ephemeral") {
      return null;
    }
    const [flag, ...parts] = arg.split("=");
    if (flag === "--container" || normalize(env.OPENCLAW_CONTAINER)) {
      return null;
    }
    if (ROOT_VALUE_FLAGS.has(flag)) {
      const rawValue = parts.length ? parts.join("=") : args[++index];
      const value = rawValue?.trim();
      if (!value || value.startsWith("-")) {
        return null;
      }
      rootArgs.push(arg, ...(parts.length ? [] : [rawValue]));
      continue;
    }
    if (ROOT_BOOLEAN_FLAGS.has(arg)) {
      rootArgs.push(arg);
      continue;
    }
    if (words.length === 1 && words[0] === "node") {
      if (flag === "--commands") {
        if (!parts.length) {
          index += 1;
        }
        continue;
      }
      if (arg === "--all-commands") {
        continue;
      }
    }
    words.push(arg);
  }
  const nodeRun = words[0] === "node" && words[1] === "run";
  // Foreground enrollment is supervised like `node run`; it hands back `node run` restart args.
  const enroll =
    (words[0] === "connect" || (words[0] === "node" && words[1] === "join")) &&
    !words.includes("--service");
  return nodeRun || enroll ? { rootArgs } : null;
}

function readPackage(packageRoot) {
  const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  if (manifest.name !== "openclaw" || typeof manifest.version !== "string") {
    throw new Error("The node runtime is not an OpenClaw package.");
  }
  return manifest;
}

export const isNodeHostLauncherChild = () => process[CHILD_MARKER] === true;

export async function runNodeHostLauncher({ entryPath, packageRoot }) {
  if (process.argv[2] === RESUME_CHILD_ARGUMENT) {
    const deviceId = process.argv[3];
    const resumeIndex = process.argv.indexOf("--resume-device", 6);
    if (
      !deviceId ||
      process.argv[4] !== "node" ||
      process.argv[5] !== "run" ||
      resumeIndex < 0 ||
      process.argv[resumeIndex + 1] !== deviceId ||
      !process.send ||
      !process.connected
    ) {
      throw new Error("Saved node resume requires its connected process owner.");
    }
    process.argv.splice(2, 2);
    // The provider owns the uncommitted child through this private channel. A
    // killed launcher closes it even when this child has already detached.
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        process.off("message", onMessage);
        process.off("disconnect", onDisconnect);
      };
      /** @param {Error} error */
      const fail = (error) => {
        cleanup();
        reject(error);
      };
      const onDisconnect = () =>
        fail(new Error("Saved node resume owner disconnected before handoff."));
      const onMessage = (message) => {
        if (message?.type !== "openclaw.node.resume-commit" || message.deviceId !== deviceId) {
          return;
        }
        process.off("message", onMessage);
        process.send({ type: "openclaw.node.resume-committed", deviceId }, (error) => {
          if (error) {
            fail(error);
            return;
          }
          cleanup();
          resolve();
        });
      };
      process.on("message", onMessage);
      process.once("disconnect", onDisconnect);
      process.send({ type: "openclaw.node.resume-ready", deviceId }, (error) => {
        if (error) {
          fail(error);
        }
      });
    });
    if (process.connected) {
      process.disconnect();
    }
    return false;
  }
  const pipeChild = process.argv[2] === PIPE_CHILD_ARGUMENT;
  if (process.argv[2] === CHILD_ARGUMENT || pipeChild) {
    if (pipeChild) {
      if (!fstatSync(3).isSocket()) {
        throw new Error("The node launcher requires its private stream.");
      }
      process[CHANNEL_MARKER] = new LauncherMessageChannel(new Socket({ fd: 3 }));
    }
    const channel = process[CHANNEL_MARKER];
    if (!(channel?.connected || (process.send && process.connected))) {
      throw new Error("The private node launcher argument requires a supervisor connection.");
    }
    process.argv.splice(2, 1);
    process[CHILD_MARKER] = true;
    (channel ?? process).once("disconnect", () => process.kill(process.pid, "SIGTERM"));
    (channel ?? process.channel)?.unref();
    return false;
  }
  if (isNodeHostLauncherChild()) {
    return false;
  }
  const invocation = parseInvocation(process.argv.slice(2), process.env);
  if (
    !invocation ||
    existsSync(path.join(packageRoot, "src", "entry.ts")) ||
    existsSync(path.join(packageRoot, ".git"))
  ) {
    return false;
  }
  const { watchNodeHostParentStdin } = await import(
    pathToFileURL(path.join(packageRoot, "dist", "node-host-launcher-bootstrap.js")).href
  );
  const manifest = readPackage(packageRoot);
  let restartArgs = process.argv.slice(2);
  let childExecArgv = process.execArgv;
  let childEnv = process.env;
  let stoppingSignal;
  let child;
  let shutdownTimer;
  const signals =
    process.platform === "win32"
      ? ["SIGTERM", "SIGINT", "SIGBREAK"]
      : ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
  const listeners = new Map();
  for (const signal of signals) {
    const listener = () => {
      stoppingSignal ??= signal;
      try {
        child?.kill(signal);
      } catch {
        // A child can finish between signal delivery and forwarding.
      }
      shutdownTimer ??= setTimeout(() => child?.kill("SIGKILL"), 30_000);
      shutdownTimer.unref();
    };
    process.on(signal, listener);
    listeners.set(signal, listener);
  }
  const stopWatchingParent = process.argv.includes("--parent-stdin")
    ? watchNodeHostParentStdin(() => listeners.get("SIGTERM")())
    : () => {};
  try {
    while (!stoppingSignal) {
      // Existing installed runtimes retain their Node IPC protocol. The package
      // explicitly advertises byte-pipe support.
      // Bun cannot yet read an inherited socket through net.Socket({ fd }).
      const pipeTransport =
        process.platform !== "win32" &&
        !process.versions.bun &&
        manifest.openclaw?.nodeLauncherTransport === "byte-pipe-v1";
      const childArgument = pipeTransport ? PIPE_CHILD_ARGUMENT : CHILD_ARGUMENT;
      let ready = false;
      let bootstrap;
      const result = await new Promise((resolve, reject) => {
        const childInvocation = resolveOpenClawCliInvocation({
          entryPath,
          execArgv: childExecArgv,
          args: [childArgument, ...restartArgs],
        });
        child = spawn(childInvocation.command, childInvocation.args, {
          env: childEnv,
          stdio: ["inherit", "inherit", "inherit", pipeTransport ? "pipe" : "ipc"],
        });
        const messages = pipeTransport ? new LauncherMessageChannel(child.stdio[3]) : child;
        messages.on("message", (message) => {
          if (!message || typeof message !== "object") {
            return;
          }
          if (message.type === "openclaw.node.bootstrap" && !ready && !stoppingSignal) {
            if (
              Array.isArray(message.execArgv) &&
              message.execArgv.every((arg) => typeof arg === "string") &&
              message.env &&
              typeof message.env === "object" &&
              Object.values(message.env).every(
                (value) => typeof value === "string" || value === undefined,
              )
            ) {
              bootstrap = { execArgv: message.execArgv, env: message.env };
              messages.send({ type: "openclaw.node.bootstrap-result", ok: true }, () => {});
            }
            return;
          }
          if (message.type === "openclaw.node.restart-args") {
            if (
              Array.isArray(message.argv) &&
              message.argv.every((arg) => typeof arg === "string") &&
              message.argv[0] === "node" &&
              message.argv[1] === "run" &&
              parseInvocation(message.argv, process.env)
            ) {
              restartArgs = [...invocation.rootArgs, ...message.argv];
            }
            return;
          }
          if (message.type === "openclaw.node.ready" && !ready && !stoppingSignal) {
            ready = true;
          }
        });
        child.on(
          "error",
          /** @param {Error} error */
          (error) => {
            if (child.pid === undefined) {
              reject(error);
            }
          },
        );
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      if (stoppingSignal) {
        process.exitCode = result.code ?? 1;
        break;
      }
      if (bootstrap && result.code === 0 && !result.signal) {
        childExecArgv = bootstrap.execArgv;
        childEnv = bootstrap.env;
        continue;
      }
      process.exitCode = result.code ?? 1;
      stoppingSignal = result.signal;
      break;
    }
  } finally {
    stopWatchingParent();
    clearTimeout(shutdownTimer);
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
  }
  if (stoppingSignal && process.platform !== "win32") {
    process.kill(process.pid, stoppingSignal);
  }
  return true;
}
