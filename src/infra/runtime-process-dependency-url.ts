import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveStandaloneNpmCliPath } from "../../cli-invocation.mjs";
import { runtimeProcessDependencyEntrypoints } from "./runtime-process-dependency-manifest.ts";

/** Resolve dependency programs from the calling package, preserving its installed dependencies. */
export function resolveRuntimeDependencyEntrypointUrl(
  name: keyof typeof runtimeProcessDependencyEntrypoints,
  moduleUrl: string,
): URL {
  const entry = runtimeProcessDependencyEntrypoints[name];
  const require = createRequire(moduleUrl);
  if (entry.kind === "standalone-package-manager") {
    const standaloneNpm = resolveStandaloneNpmCliPath();
    return pathToFileURL(
      standaloneNpm
        ? path.join(path.dirname(standaloneNpm), path.basename(entry.relativePath))
        : path.join(path.dirname(require.resolve(entry.packageJsonSpecifier)), entry.relativePath),
    );
  }
  return pathToFileURL(require.resolve(entry.specifier));
}

export { resolveRuntimeDependencyEntrypointUrlFromDirectory } from "../../runtime-process-bootstrap.generated.mjs";
