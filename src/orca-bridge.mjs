/**
 * Orca CLI bridge adapter (verified against Orca v1.4.308).
 *
 * Uses an injectable `runCommand(bin, args, { stdinText, timeoutMs })` so
 * unit tests can verify exact CLI arguments without invoking a live Orca host.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function resolveOrcaBin({
  env = process.env,
  platform = process.platform,
  existsSync = fs.existsSync,
} = {}) {
  if (env.ORCA_BIN) return env.ORCA_BIN;
  if (platform === "darwin") {
    const macAppBin = "/Applications/Orca.app/Contents/Resources/bin/orca";
    if (existsSync(macAppBin)) return macAppBin;
    return "orca";
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || "";
    if (localAppData) {
      const candidates = [
        path.win32.join(localAppData, "Programs", "Orca", "resources", "bin", "orca.exe"),
        path.win32.join(localAppData, "Programs", "Orca", "resources", "bin", "orca.cmd"),
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
    }
    return "orca";
  }
  return "orca";
}

export const DEFAULT_ORCA_BIN = resolveOrcaBin();

export function defaultRunCommand(
  bin,
  args,
  { stdinText, timeoutMs = 30_000, platform = process.platform } = {},
) {
  return new Promise((resolve, reject) => {
    const isWinCmd = platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: isWinCmd,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = timeoutMs
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill("SIGTERM");
          reject(new Error(`Orca CLI timed out after ${timeoutMs}ms: ${bin} ${args.join(" ")}`));
        }, timeoutMs)
      : undefined;

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

export function parseOrcaJsonOutput(stdout, stderr, code, commandLabel) {
  const trimmed = String(stdout || "").trim();
  if (trimmed) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON from Orca (${commandLabel}, exit ${code}): ${trimmed}`);
    }
    if (parsed && parsed.ok === false) {
      const msg = parsed.error?.message || parsed.message || JSON.stringify(parsed.error || parsed);
      const err = new Error(`Orca command failed (${commandLabel}): ${msg}`);
      err.orcaError = parsed.error || parsed;
      err.exitCode = code;
      throw err;
    }
    return parsed?.result ?? parsed;
  }
  if (code !== 0) {
    throw new Error(`Orca command failed (${commandLabel}, exit ${code}): ${String(stderr || "").trim()}`);
  }
  return {};
}

export function normalizeSessionAddress(sessionId) {
  const raw = String(sessionId || "").trim();
  if (!raw) throw new Error("Missing Orca session ID.");
  return raw.startsWith("orca_session_id:") ? raw : `orca_session_id:${raw}`;
}

/** True when this process is not an Orca chat/terminal caller (e.g. launchd serve). */
export function hasOrcaCallerContext(env = process.env) {
  return Boolean(env.ORCA_TERMINAL_HANDLE || env.ORCA_AGENT_SESSION_ID);
}

export function isMissingOrcaCallerError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  const code = err?.orcaError?.code;
  return (
    code === "missing_caller" ||
    code === "caller_required" ||
    /Could not determine the calling terminal/i.test(msg) ||
    /ORCA_TERMINAL_HANDLE/i.test(msg)
  );
}

export function pickBotChatSessionId(chatsResult, { chat } = {}) {
  const chats = Array.isArray(chatsResult?.chats)
    ? chatsResult.chats
    : Array.isArray(chatsResult)
      ? chatsResult
      : [];
  if (chats.length === 0) return null;
  const want = chat === undefined || chat === null || chat === "" ? null : String(chat);
  if (want && want !== "new") {
    const exact = chats.find((c) => String(c?.id) === want);
    if (exact?.id) return String(exact.id);
  }
  const home = chats.find((c) => c?.home === true) || chats[0];
  return home?.id ? String(home.id) : null;
}

export function createOrcaBridge({
  orcaBin = DEFAULT_ORCA_BIN,
  runCommand = defaultRunCommand,
  defaultTimeoutMs = 30_000,
  env = process.env,
} = {}) {
  async function execJson(args, { stdinText, timeoutMs = defaultTimeoutMs, allowExitCodes = [0] } = {}) {
    const res = await runCommand(orcaBin, [...args, "--json"], { stdinText, timeoutMs });
    if (!allowExitCodes.includes(res.code) && !String(res.stdout || "").trim()) {
      throw new Error(
        `Orca CLI failed (${args.slice(0, 3).join(" ")}, exit ${res.code}): ${res.stderr?.trim() || "no output"}`,
      );
    }
    return parseOrcaJsonOutput(res.stdout, res.stderr, res.code, args.slice(0, 3).join(" "));
  }

  async function resolveBotChatSessionId({ botName, chat }) {
    const listed = await execJson(
      botName ? ["bot", "chats", "--bot", botName] : ["bot", "chats"],
    );
    const sessionId = pickBotChatSessionId(listed, { chat });
    if (!sessionId) {
      throw new Error(
        `Orca bot "${botName}" has no chat session to deliver into (chat=${chat ?? "home"}).`,
      );
    }
    return sessionId;
  }

  async function deliverToBotViaAgentChat({ botName, subject, body, chat }) {
    const sessionId = await resolveBotChatSessionId({ botName, chat });
    const text = subject ? `[${subject}]\n\n${String(body ?? "")}` : String(body ?? "");
    const sendResult = await execJson(["agent", "send", normalizeSessionAddress(sessionId), text]);
    return {
      ...sendResult,
      messageId: sendResult?.receipt?.requestId || sendResult?.mutation?.requestId || sendResult?.requestId || null,
      delivery: "agent_send",
      chatSessionId: sessionId,
    };
  }

  return {
    async listBots() {
      return execJson(["bot", "list"]);
    },

    async listBotChats({ botName, all = false } = {}) {
      const args = ["bot", "chats"];
      if (botName) args.push("--bot", botName);
      if (all) args.push("--all");
      return execJson(args);
    },

    async addBotMcpTool({ botName, name, commandOrUrl }) {
      if (!commandOrUrl) throw new Error("Missing MCP server command or URL.");
      const args = ["bot", "tools", "add", commandOrUrl];
      if (name) args.push("--name", name);
      if (botName) args.push("--bot", botName);
      return execJson(args);
    },

    /**
     * Send a message to an Orca Bot (`--to bot:<name>`).
     * Orca v1.4.308 requires explicit `--type handoff|question|status` and `--subject`.
     *
     * Headless Local `serve` (launchd / Task Scheduler / systemd) has no Orca caller
     * context. In that case — or when orchestration refuses for a missing caller —
     * fall back to `orca agent send` into the bot's Home chat (or `--chat` target).
     * That still wakes the bot; replies continue via MCP `we_send_reply`.
     */
    async sendToBot({
      botName,
      subject,
      body,
      type = "question",
      chat,
      item,
      files = [],
      from,
      runId,
      priority,
      retryRequest,
    }) {
      if (!botName) throw new Error("Missing botName.");
      if (!subject) throw new Error("Missing subject.");
      if (!["question", "handoff", "status"].includes(type)) {
        throw new Error(`Invalid bot message type: ${type}`);
      }

      const canUseAgentFallback =
        type === "question" &&
        (chat === undefined || chat === null || chat === "" || String(chat) !== "new") &&
        (!files || files.length === 0) &&
        item === undefined;

      // Prefer agent-send when this process is clearly not an Orca caller (OS daemon).
      if (canUseAgentFallback && !from && !hasOrcaCallerContext(env)) {
        return deliverToBotViaAgentChat({ botName, subject, body, chat });
      }

      const args = [
        "orchestration",
        "send",
        "--to",
        `bot:${botName}`,
        "--type",
        type,
        "--subject",
        subject,
        "--body-file",
        "-",
      ];
      if (chat) args.push("--chat", String(chat));
      if (item !== undefined && item !== null) args.push("--item", String(item));
      if (from) args.push("--from", String(from));
      if (runId) args.push("--run", String(runId));
      if (priority) args.push("--priority", String(priority));
      if (retryRequest) args.push("--retry-request", String(retryRequest));
      for (const filePath of files) {
        args.push("--file", String(filePath));
      }
      try {
        return await execJson(args, { stdinText: String(body ?? "") });
      } catch (err) {
        if (canUseAgentFallback && isMissingOrcaCallerError(err)) {
          return deliverToBotViaAgentChat({ botName, subject, body, chat });
        }
        throw err;
      }
    },

    async createRun({ objective, from, retryRequest }) {
      if (!objective) throw new Error("Missing Run objective.");
      const args = ["orchestration", "run-create", "--objective", objective];
      if (from) args.push("--from", String(from));
      if (retryRequest) args.push("--retry-request", String(retryRequest));
      return execJson(args);
    },

    async checkMessages({ runId, terminal, wait = false, peek = false, types, timeoutMs } = {}) {
      const args = ["orchestration", "check"];
      if (runId) args.push("--run", String(runId));
      if (terminal) args.push("--terminal", String(terminal));
      if (wait) args.push("--wait");
      if (peek) args.push("--peek");
      if (Array.isArray(types) && types.length > 0) args.push("--types", types.join(","));
      if (timeoutMs) args.push("--timeout-ms", String(timeoutMs));
      return execJson(args, {
        timeoutMs: timeoutMs ? Number(timeoutMs) + 5000 : defaultTimeoutMs,
      });
    },

    async replyToMessage({ id, body, from, runId }) {
      if (!id) throw new Error("Missing message id.");
      const args = ["orchestration", "reply", "--id", String(id), "--body-file", "-"];
      if (from) args.push("--from", String(from));
      if (runId) args.push("--run", String(runId));
      return execJson(args, { stdinText: String(body ?? "") });
    },

    async listAgents() {
      return execJson(["agent", "list"]);
    },

    async sendToAgentChat({ sessionId, text, now = false, retryRequest }) {
      const address = normalizeSessionAddress(sessionId);
      const args = ["agent", "send", address, String(text ?? "")];
      if (now) args.push("--now");
      if (retryRequest) args.push("--retry-request", String(retryRequest));
      return execJson(args);
    },

    async waitAgentTurn({ requestId, timeoutSec = 120 }) {
      if (!requestId) throw new Error("Missing requestId.");
      const res = await runCommand(
        orcaBin,
        ["agent", "wait", String(requestId), "--timeout", String(timeoutSec), "--json"],
        { timeoutMs: (Number(timeoutSec) + 10) * 1000 },
      );
      // `orca agent wait` exits 2 on timed_out while still returning structured JSON.
      if (res.code === 2 && String(res.stdout || "").trim()) {
        const parsed = JSON.parse(res.stdout.trim());
        return { ...(parsed.result ?? parsed), timedOut: true };
      }
      return parseOrcaJsonOutput(res.stdout, res.stderr, res.code, "agent wait");
    },

    async readAgentTranscript({ sessionId, limit = 10 }) {
      const address = normalizeSessionAddress(sessionId);
      return execJson(["agent", "read", address, "--limit", String(limit)]);
    },
  };
}
