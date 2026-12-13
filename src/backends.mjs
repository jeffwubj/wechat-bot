/**
 * Bot backend kinds.
 *
 * - local : always-on desktop bots (e.g. Orca on macOS/Windows).
 *           Keep a resident long-poll daemon + OS auto-start.
 * - grok  : cloud bots that sleep / get billed by wake cycles.
 *           Use chatting → waiting → offline + a periodic routine.
 */

export const BACKEND_KINDS = Object.freeze(["local", "grok"]);

export function normalizeBackendKind(raw, { fallback = "local" } = {}) {
  const kind = String(raw || "")
    .trim()
    .toLowerCase();
  if (!kind) return fallback;
  if (kind === "orca" || kind === "desktop" || kind === "resident") return "local";
  if (kind === "xai" || kind === "grokbot") return "grok";
  if (!BACKEND_KINDS.includes(kind)) {
    throw new Error(
      `Unknown backend "${raw}". Supported: ${BACKEND_KINDS.join(", ")} (aliases: orca→local, grokbot→grok).`,
    );
  }
  return kind;
}

export function assertBackendReady(kind) {
  return normalizeBackendKind(kind);
}

export function describeBackend(kind) {
  switch (normalizeBackendKind(kind, { fallback: "local" })) {
    case "local":
      return {
        kind: "local",
        wakeModel: "resident",
        recommendedCommands: ["serve", "autostart"],
        notes:
          "Always-on local bots (Orca). Keep a long-poll daemon with OS auto-start and MCP reply tool.",
      };
    case "grok":
      return {
        kind: "grok",
        wakeModel: "sleepable",
        recommendedCommands: ["listen", "pull", "reply"],
        notes:
          "Cloud Grok bots that sleep. Prefer chatting(2m)→waiting(10m@1m)→offline, plus a 20-minute routine.",
      };
    default:
      return { kind, wakeModel: "unknown", recommendedCommands: [], notes: "" };
  }
}
