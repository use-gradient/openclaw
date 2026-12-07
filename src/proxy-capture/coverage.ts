import { resolveDebugProxySettings, type DebugProxySettings } from "./env.js";
import type { CaptureProtocol } from "./types.js";

// Debug-proxy coverage records which transport seams are fully captured versus
// merely routed through a proxy, so operators know where packet evidence is weak.
export type DebugProxyCoverageStatus = "captured" | "proxy-only" | "uncovered";

export type DebugProxyCoverageEntry = {
  id: string;
  label: string;
  modulePath: string;
  protocols: CaptureProtocol[];
  status: DebugProxyCoverageStatus;
  notes: string;
};

const DEBUG_PROXY_COVERAGE_ENTRIES: readonly DebugProxyCoverageEntry[] = [
  {
    id: "provider-transport-fetch",
    label: "Provider HTTP transport",
    modulePath: "src/agents/provider-transport-fetch.ts",
    protocols: ["http", "https", "sse"],
    status: "captured",
    notes:
      "Central provider request path routes through explicit proxy overrides and records request/response payloads.",
  },
];

let warnedCoverageSessionKey: string | null = null;

export function buildDebugProxyCoverageReport() {
  const counts = { captured: 0, "proxy-only": 0, uncovered: 0 };
  for (const entry of DEBUG_PROXY_COVERAGE_ENTRIES) {
    counts[entry.status] += 1;
  }
  const summary = {
    total: DEBUG_PROXY_COVERAGE_ENTRIES.length,
    captured: counts.captured,
    proxyOnly: counts["proxy-only"],
    uncovered: counts.uncovered,
  };
  return { summary, entries: DEBUG_PROXY_COVERAGE_ENTRIES };
}

export function maybeWarnAboutDebugProxyCoverage(
  settings: DebugProxySettings = resolveDebugProxySettings(),
  warn: (message: string) => void = (message) => console.warn(message),
): void {
  if (!settings.enabled || !settings.required) {
    return;
  }
  const sessionKey = `${settings.sessionId}:${settings.proxyUrl ?? ""}`;
  // Warn once per capture session/proxy URL; the gaps are static enough that
  // repeating them during a run only adds noise.
  if (warnedCoverageSessionKey === sessionKey) {
    return;
  }
  warnedCoverageSessionKey = sessionKey;

  const report = buildDebugProxyCoverageReport();
  const { summary } = report;
  const partial = report.entries.filter((entry) => entry.status !== "captured");
  if (partial.length === 0) {
    return;
  }
  warn(
    `[openclaw proxy] debug proxy coverage: ${summary.captured}/${summary.total} captured, ${summary.proxyOnly} proxy-only, ${summary.uncovered} uncovered.`,
  );
  warn(
    `[openclaw proxy] remaining gaps: ${partial.map((entry) => entry.id).join(", ")}. Run \`openclaw proxy coverage\` for details.`,
  );
}
