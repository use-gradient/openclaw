// Stable entry for service commands.
import { createLazyRuntimeMethodBinder } from "../shared/lazy-runtime.js";

export { registerDaemonCli } from "./daemon-cli/register.js";
export { addGatewayServiceCommands } from "./daemon-cli/register-service-commands.js";
export type {
  DaemonInstallOptions,
  DaemonStatusOptions,
  GatewayRpcOpts,
} from "./daemon-cli/types.js";

const install = createLazyRuntimeMethodBinder(() => import("./daemon-cli/install.js"));
const lifecycle = createLazyRuntimeMethodBinder(() => import("./daemon-cli/lifecycle.js"));
const status = createLazyRuntimeMethodBinder(() => import("./daemon-cli/status.js"));

export const runDaemonInstall = install((runtime) => runtime.runDaemonInstall);
export const runDaemonRestart = lifecycle((runtime) => runtime.runDaemonRestart);
export const runDaemonStart = lifecycle((runtime) => runtime.runDaemonStart);
export const runDaemonStop = lifecycle((runtime) => runtime.runDaemonStop);
export const runDaemonUninstall = lifecycle((runtime) => runtime.runDaemonUninstall);
export const runDaemonStatus = status((runtime) => runtime.runDaemonStatus);
