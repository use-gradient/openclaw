import { isSensitiveUrlQueryParamName } from "@openclaw/net-policy/redact-sensitive-url";
import {
  type ControlUiSessionPathTarget,
  parseControlUiSessionPath,
} from "@openclaw/session-url-contract/parse";
import { buildGatewayConnectionDetailsWithResolvers } from "../gateway/connection-details.js";
import { normalizeWebSocketProtocol } from "../gateway/websocket-protocol.js";
import { parseAgentSessionKey } from "../routing/session-key.js";

const SESSION_TARGET_HELP =
  "Accepted session targets: https://host[/base]/{chat|dashboard}/<agent>[/<ref>], <host>/<agent>/<ref>, or a bare <slug>-<shortid>, <shortid>, or agent:... key.";

export class SessionTargetParseError extends Error {
  constructor() {
    super(SESSION_TARGET_HELP);
    this.name = "SessionTargetParseError";
  }
}

export type SessionTargetRef =
  | { kind: "main" }
  | { kind: "short"; shortId: string; slugHint?: string }
  | { kind: "literal"; sessionKey: string };

export type SessionTargetInput =
  | {
      kind: "url";
      origin: string;
      basePath: string;
      agentId: string;
      ref: SessionTargetRef;
    }
  | { kind: "ref"; ref: Exclude<SessionTargetRef, { kind: "main" }> };

function refFromPathTarget(target: ControlUiSessionPathTarget): SessionTargetRef {
  if (target.kind === "main") {
    return { kind: "main" };
  }
  if (target.kind === "short") {
    return {
      kind: "short",
      shortId: target.shortId,
      ...(target.slugHint ? { slugHint: target.slugHint } : {}),
    };
  }
  return { kind: "literal", sessionKey: target.sessionKey };
}

function parseControlPath(pathname: string) {
  const direct = parseControlUiSessionPath(pathname);
  if (direct) {
    return { basePath: "", target: direct };
  }
  const segments = pathname.split("/");
  for (let index = segments.length - 1; index > 0; index -= 1) {
    if (segments[index] !== "chat" && segments[index] !== "dashboard") {
      continue;
    }
    const basePath = segments.slice(0, index).join("/");
    const target = parseControlUiSessionPath(pathname, basePath);
    if (target) {
      return { basePath, target };
    }
  }
  throw new SessionTargetParseError();
}

function rejectUrlCredentials(url: URL): void {
  const fragmentParams = new URLSearchParams(url.hash.replace(/^#/u, ""));
  const sensitiveParam = [...url.searchParams.keys(), ...fragmentParams.keys()].some(
    isSensitiveUrlQueryParamName,
  );
  if (url.username || url.password || sensitiveParam) {
    throw new Error(
      "Session URLs must not contain credentials. Pass --token or --password instead.",
    );
  }
}

function parseSessionUrl(raw: string): SessionTargetInput {
  const url = URL.parse(raw);
  if (!url) {
    throw new SessionTargetParseError();
  }
  rejectUrlCredentials(url);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw new SessionTargetParseError();
  }
  url.protocol = normalizeWebSocketProtocol(url.protocol);
  const parsed = parseControlPath(url.pathname);
  const gatewayUrl = `${url.origin}${parsed.basePath}`;
  // Keep the established plaintext transport gate and its operator guidance canonical.
  buildGatewayConnectionDetailsWithResolvers({ config: {}, url: gatewayUrl });
  return {
    kind: "url",
    origin: url.origin,
    basePath: parsed.basePath,
    agentId: parsed.target.agentId,
    ref: refFromPathTarget(parsed.target),
  };
}

function parseHostShorthand(raw: string): SessionTargetInput | null {
  const normalized = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const parts = normalized.split("/");
  if (parts.length !== 3 || parts.some((part) => !part)) {
    return null;
  }
  const host = URL.parse(`wss://${parts[0]}`);
  if (!host) {
    throw new SessionTargetParseError();
  }
  rejectUrlCredentials(host);
  if (host.pathname !== "/" || host.search || host.hash) {
    throw new SessionTargetParseError();
  }
  const target = parseControlUiSessionPath(`/dashboard/${parts[1]}/${parts[2]}`);
  if (!target) {
    throw new SessionTargetParseError();
  }
  return {
    kind: "url",
    origin: host.origin,
    basePath: "",
    agentId: target.agentId,
    ref: refFromPathTarget(target),
  };
}

export function parseSessionTargetInput(raw: string): SessionTargetInput {
  const value = raw.trim();
  if (!value) {
    throw new SessionTargetParseError();
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    return parseSessionUrl(value);
  }
  const agentKey = parseAgentSessionKey(value);
  if (agentKey) {
    return {
      kind: "ref",
      ref: {
        kind: "literal",
        sessionKey: `agent:${agentKey.agentId}:${agentKey.rest}`,
      },
    };
  }
  const shorthand = parseHostShorthand(value);
  if (shorthand) {
    return shorthand;
  }
  const short = parseControlUiSessionPath(`/dashboard/main/${value}`);
  if (short?.kind === "short") {
    return {
      kind: "ref",
      ref: {
        kind: "short",
        shortId: short.shortId,
        ...(short.slugHint ? { slugHint: short.slugHint } : {}),
      },
    };
  }
  throw new SessionTargetParseError();
}
