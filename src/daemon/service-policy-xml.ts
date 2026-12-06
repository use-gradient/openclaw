import { DOMParser } from "linkedom";

export type ServicePolicyXmlKeys = readonly string[] | { launchdStartup: readonly string[] };

/** Preserve audited native policy nodes without decoding plist data/date values as JSON. */
export function preserveServicePolicyXml(
  generated: string,
  previous: string,
  keys: ServicePolicyXmlKeys,
  format: "plist" | "Task",
): string {
  const parser = new DOMParser();
  const candidate = parser.parseFromString(generated, "text/xml");
  const installed = parser.parseFromString(previous, "text/xml");
  const field = (document: typeof candidate, key: string) =>
    format === "plist"
      ? [...document.querySelectorAll("plist > dict > key")].find(
          (node) => node.textContent === key,
        )?.nextElementSibling
      : document.querySelector(key.replaceAll(".", " > "));
  const startup = ["RunAtLoad", "KeepAlive"];
  const selected = "launchdStartup" in keys ? new Set([...keys.launchdStartup, ...startup]) : keys;
  for (const key of selected) {
    const original = field(installed, key);
    const replacement = field(candidate, key);
    if (!replacement || (!original && !("launchdStartup" in keys && startup.includes(key)))) {
      throw new Error(`Custom service policy ${key} disappeared before publication.`);
    }
    // An omitted launchd startup key is off. Store that explicitly for subsequent starts.
    replacement.replaceWith(original?.cloneNode(true) ?? candidate.createElement("false"));
  }
  return `${generated.slice(0, generated.indexOf(`<${format}`))}${candidate.documentElement.outerHTML}\n`;
}
