#!/usr/bin/env node
/**
 * wechat-bot CLI — multi-profile WeChat iLink gateway for local bots (Orca)
 * and sleepable cloud bots (Grok).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  installAutoStart,
  queryAutoStartStatus,
  uninstallAutoStart,
} from "./autostart.mjs";
import {
  assertBackendReady,
  describeBackend,
  normalizeBackendKind,
} from "./backends.mjs";
import { acquireDaemonLock, isProcessAlive, readLockInfo } from "./daemon-lock.mjs";
import {
  DEFAULT_BOT_TYPE,
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  FIXED_BASE_URL,
  buildQrPresentment,
  createILinkClient,
  isApiErrorResponse,
  isContextTokenValid,
  isStaleTokenResponse,
} from "./ilink-client.mjs";
import { listenWithStateMachine } from "./listen.mjs";
import { DEFAULT_ORCA_BIN, createOrcaBridge } from "./orca-bridge.mjs";
import { BridgeDaemon } from "./router.mjs";
import {
  applyUpdatesToState,
  getProfileBinding,
  listSavedProfiles,
  loadBindings,
  loadProfileState,
  normalizeProfileSlug,
  resolveBindingsPath,
  resolveProfileStatePath,
  saveBindings,
  saveProfileState,
  upsertProfileBinding,
  withRouteMode,
} from "./store.mjs";

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cmdLoginStart(flags, stateFile, ilinkClient) {
  const botType = String(flags["bot-type"] || DEFAULT_BOT_TYPE);
  const existing = loadProfileState(stateFile);
  const qr = await ilinkClient.fetchQrCode({
    botType,
    localTokenList: existing.token ? [existing.token] : [],
  });
  saveProfileState(
    {
      ...existing,
      pendingLogin: {
        qrcode: qr.qrcode,
        qrcodeUrl: qr.qrcode_img_content,
        pollingBaseUrl: FIXED_BASE_URL,
        botType,
        status: "waiting",
        startedAtMs: Date.now(),
      },
    },
    stateFile,
  );

  let bgPid = null;
  if (flags["watch-bg"]) {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), "login-wait", "--timeout-sec", "300", "--state", stateFile],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    bgPid = child.pid ?? null;
  }

  const present = buildQrPresentment(qr.qrcode_img_content);
  console.log(
    JSON.stringify(
      {
        bg_pid: bgPid,
        ok: true,
        qrcode: qr.qrcode,
        // iLink field name kept for compatibility; value is a URL, not an image.
        qrcode_img_content: qr.qrcode_img_content,
        qrcode_url: present.qrcode_url,
        qr_image_url: present.qr_image_url,
        qr_markdown: present.qr_markdown,
        user_hint: present.user_hint,
        display_rule:
          "Render qr_markdown (or an image from qr_image_url) in chat. Do NOT paste only qrcode_url — chat UIs often fail to show a scannable QR from a bare link.",
        choice_card: {
          prompt: "WeChat login QR is ready. After you scan (or if the phone asks for a code), pick one:",
          options: [
            {
              id: "scanned",
              label: "Scanned",
              description: "I confirmed on the phone — poll login-wait now",
              next: "login-wait --timeout-sec 180",
            },
            {
              id: "new_qr",
              label: "New QR",
              description: "This code expired or failed — fetch a fresh one",
              next: "login-start",
            },
            {
              id: "verify_code",
              label: "I have a verify code",
              description: "Phone shows digits — you will paste them next",
              next: "login-wait --verify-code <digits> --timeout-sec 180",
            },
          ],
          rules: [
            "Present these as clickable choices / a choice card in chat — do not ask the user to type 'scanned'.",
            "Do not run login-wait until the user picks Scanned or provides verify-code digits.",
            "Do not rely on a silent background login-wait; the user must be able to pick New QR or enter a code.",
            "When login-wait returns ok:true, continue bind + autostart without asking them to type again.",
          ],
        },
        stateFile,
      },
      null,
      2,
    ),
  );
}

async function cmdLoginWait(flags, stateFile, ilinkClient) {
  const timeoutSec = Number(flags["timeout-sec"] || 120);
  let verifyCode = flags["verify-code"] ? String(flags["verify-code"]) : undefined;
  let state = loadProfileState(stateFile);
  const pending = state.pendingLogin;
  if (!pending?.qrcode) {
    throw new Error("No pendingLogin QR code in state. Run `login-start` first.");
  }

  let pollingBaseUrl = pending.pollingBaseUrl || FIXED_BASE_URL;
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (loadProfileState(stateFile).pendingLogin?.qrcode !== pending.qrcode) {
      console.log(JSON.stringify({ ok: false, status: "superseded" }, null, 2));
      process.exitCode = 2;
      return;
    }
    const status = await ilinkClient.pollQrStatus({
      baseUrl: pollingBaseUrl,
      qrcode: pending.qrcode,
      verifyCode,
    });
    if (status.status === "scaned") {
      verifyCode = undefined;
    } else if (status.status === "need_verifycode") {
      console.log(JSON.stringify({ ok: false, status: "need_verifycode" }, null, 2));
      process.exitCode = 2;
      return;
    } else if (status.status === "scaned_but_redirect" && status.redirect_host) {
      pollingBaseUrl = `https://${status.redirect_host}`;
    } else if (status.status === "expired" || status.status === "verify_code_blocked") {
      console.log(JSON.stringify({ ok: false, status: status.status }, null, 2));
      process.exitCode = 2;
      return;
    } else if (status.status === "confirmed") {
      const { pendingLogin: _drop, ...rest } = loadProfileState(stateFile);
      const nowMs = Date.now();
      const nextState = {
        ...rest,
        token: status.bot_token,
        baseUrl: status.baseurl || FIXED_BASE_URL,
        accountId: status.ilink_bot_id,
        userId: status.ilink_user_id,
        lastUserId: status.ilink_user_id || rest.lastUserId,
        loggedInAtIso: new Date(nowMs).toISOString(),
        status: "connected",
      };
      saveProfileState(nextState, stateFile);
      console.log(
        JSON.stringify(
          {
            ok: true,
            accountId: nextState.accountId,
            userId: nextState.userId,
            baseUrl: nextState.baseUrl,
            stateFile,
          },
          null,
          2,
        ),
      );
      return;
    }
    await sleep(1000);
  }
  console.log(JSON.stringify({ ok: false, status: "timeout" }, null, 2));
  process.exitCode = 2;
}

async function cmdLogin(flags, stateFile, ilinkClient) {
  const botType = String(flags["bot-type"] || DEFAULT_BOT_TYPE);
  const timeoutSec = Number(flags["timeout-sec"] || 300);
  const existing = loadProfileState(stateFile);
  const qr = await ilinkClient.fetchQrCode({
    botType,
    localTokenList: existing.token ? [existing.token] : [],
  });

  saveProfileState(
    {
      ...existing,
      pendingLogin: {
        qrcode: qr.qrcode,
        qrcodeUrl: qr.qrcode_img_content,
        pollingBaseUrl: FIXED_BASE_URL,
        botType,
        status: "waiting",
        startedAtMs: Date.now(),
      },
    },
    stateFile,
  );

  const present = buildQrPresentment(qr.qrcode_img_content);
  console.error("\n请用手机微信（8.0.70+，含 ClawBot 插件）扫描下方二维码确认登录：");
  console.error(present.qr_image_url);
  console.error(`(backup link) ${present.qrcode_url}`);
  console.error("");

  let pollingBaseUrl = FIXED_BASE_URL;
  let verifyCode;
  let scannedPrinted = false;
  const deadline = Date.now() + timeoutSec * 1000;

  while (Date.now() < deadline) {
    const status = await ilinkClient.pollQrStatus({
      baseUrl: pollingBaseUrl,
      qrcode: qr.qrcode,
      verifyCode,
    });
    if (status.status === "wait") {
      process.stderr.write(".");
    } else if (status.status === "scaned") {
      verifyCode = undefined;
      if (!scannedPrinted) {
        scannedPrinted = true;
        console.error("\n已扫码，请在手机上点击确认...");
      }
    } else if (status.status === "need_verifycode") {
      verifyCode = await promptLine("\n请输入手机微信上显示的数字验证码: ");
      continue;
    } else if (status.status === "scaned_but_redirect" && status.redirect_host) {
      pollingBaseUrl = `https://${status.redirect_host}`;
      console.error(`\n切换轮询域名至 ${pollingBaseUrl}`);
    } else if (status.status === "expired" || status.status === "verify_code_blocked") {
      throw new Error(`QR login stopped (${status.status}).`);
    } else if (status.status === "confirmed") {
      const { pendingLogin: _drop, ...rest } = loadProfileState(stateFile);
      const nowMs = Date.now();
      const nextState = {
        ...rest,
        token: status.bot_token,
        baseUrl: status.baseurl || FIXED_BASE_URL,
        accountId: status.ilink_bot_id,
        userId: status.ilink_user_id,
        lastUserId: status.ilink_user_id || rest.lastUserId,
        loggedInAtIso: new Date(nowMs).toISOString(),
        status: "connected",
      };
      saveProfileState(nextState, stateFile);
      console.error("\n登录成功，凭据已保存至:", stateFile);
      console.log(
        JSON.stringify(
          {
            ok: true,
            accountId: nextState.accountId,
            userId: nextState.userId,
            baseUrl: nextState.baseUrl,
            stateFile,
          },
          null,
          2,
        ),
      );
      return;
    }
    await sleep(1000);
  }
  throw new Error(`QR login timed out after ${timeoutSec}s.`);
}

async function cmdBots(orcaBridge) {
  const [botsRes, agentsRes] = await Promise.all([
    orcaBridge.listBots().catch((err) => ({ error: err.message })),
    orcaBridge.listAgents().catch((err) => ({ error: err.message })),
  ]);
  const profiles = listSavedProfiles();
  const chatSessions = Array.isArray(agentsRes?.agents)
    ? agentsRes.agents
        .filter((a) => a.kind === "chat" && a.orcaSessionId)
        .map((a) => ({
          orcaSessionId: a.orcaSessionId,
          agent: a.agent,
          repo: a.repo,
          workspace: a.workspace,
          title: a.title,
        }))
    : [];

  console.log(
    JSON.stringify(
      {
        orcaBots: botsRes?.bots ?? [],
        orcaBotsError: botsRes?.error ?? null,
        orcaChatSessions: chatSessions,
        orcaAgentsError: agentsRes?.error ?? null,
        savedProfiles: profiles,
      },
      null,
      2,
    ),
  );
}

function cmdBind(flags, profile, bindingsFile) {
  const current = loadBindings(bindingsFile);
  const allowRaw = flags.allow ? String(flags.allow).split(",") : undefined;
  const patch = {};

  if (flags.backend) {
    patch.backend = assertBackendReady(flags.backend);
  }
  if (flags.bot) {
    patch.kind = "bot";
    patch.botName = String(flags.bot);
    patch.backend = patch.backend || "local";
    patch.mcpToolName = flags["mcp-tool"] ? String(flags["mcp-tool"]) : "we_send_reply";
  } else if (flags.session) {
    patch.kind = "session";
    patch.sessionId = String(flags.session);
    patch.backend = patch.backend || "local";
  } else if (flags.backend && normalizeBackendKind(flags.backend) === "grok") {
    // Grok profiles don't need an Orca bot/session target; they reply via CLI.
    patch.kind = "grok";
    patch.backend = "grok";
  }
  if (flags.chat) patch.defaultChatId = String(flags.chat);
  if (allowRaw) patch.allowedUsers = allowRaw;
  if (flags["allow-all"] !== undefined) patch.allowAll = Boolean(flags["allow-all"]);

  if (!patch.kind && !getProfileBinding(current, profile)) {
    throw new Error(
      "bind requires --bot <name>, --session <id>, or --backend grok (for sleepable Grok bots).",
    );
  }

  const next = upsertProfileBinding(current, profile, patch);
  saveBindings(next, bindingsFile);
  console.log(
    JSON.stringify(
      {
        ok: true,
        bindingsFile,
        binding: next.profiles[profile],
        backendInfo: describeBackend(next.profiles[profile]?.backend || "local"),
      },
      null,
      2,
    ),
  );
}

function cmdStatus(profile, stateFile, bindingsFile) {
  const state = loadProfileState(stateFile);
  const bindings = loadBindings(bindingsFile);
  const binding = getProfileBinding(bindings, profile);
  const nowMs = Date.now();
  const sessions = Object.entries(state.sessions || {}).map(([userId, info]) => ({
    userId,
    updatedAtIso: info.updatedAtIso,
    contextTokenValid: isContextTokenValid(info, nowMs),
    ageSec: info.updatedAtMs ? Math.round((nowMs - info.updatedAtMs) / 1000) : null,
  }));
  console.log(
    JSON.stringify(
      {
        profile,
        stateFile,
        hasToken: Boolean(state.token),
        status: state.status,
        accountId: state.accountId ?? null,
        userId: state.userId ?? null,
        lastUserId: state.lastUserId ?? null,
        getUpdatesBufLength: (state.getUpdatesBuf || "").length,
        binding,
        sessions,
      },
      null,
      2,
    ),
  );
}

async function cmdPull(flags, stateFile, ilinkClient) {
  const state = loadProfileState(stateFile);
  const resp = await ilinkClient.getUpdates({
    baseUrl: state.baseUrl || FIXED_BASE_URL,
    token: state.token,
    getUpdatesBuf: state.getUpdatesBuf || "",
    timeoutMs: Number(flags["timeout-ms"] || 5000),
  });
  if (isApiErrorResponse(resp)) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          ret: resp.ret ?? null,
          errcode: resp.errcode ?? null,
          errmsg: resp.errmsg ?? null,
          staleToken: isStaleTokenResponse(resp),
        },
        null,
        2,
      ),
    );
    process.exitCode = 2;
    return;
  }
  const applied = applyUpdatesToState(state, resp);
  let nextState = { ...applied.state, status: "connected" };
  if (flags["set-mode"] && typeof flags["set-mode"] === "string" && applied.messages.length === 0) {
    nextState = withRouteMode(nextState, String(flags["set-mode"]));
  } else if (applied.messages.length > 0) {
    nextState = withRouteMode(nextState, "chatting", { lastMessageAtMs: Date.now() });
  }
  saveProfileState(nextState, stateFile);
  console.log(
    JSON.stringify(
      {
        ok: true,
        timedOut: Boolean(resp.timed_out),
        mode: nextState.route?.mode || null,
        count: applied.messages.length,
        messages: applied.messages,
        recent_history: nextState.history,
      },
      null,
      2,
    ),
  );
}

async function cmdListen(flags, stateFile, ilinkClient) {
  const res = await listenWithStateMachine({
    stateFile,
    ilinkClient,
    chatSec: Number(flags["chat-sec"] || 120),
    waitSec: Number(flags["wait-sec"] || 600),
    waitIntervalSec: Number(flags["wait-interval-sec"] || 60),
    onEvent: (evt) => {
      if (evt.event === "mode") {
        console.error(`[${new Date().toISOString()}] route mode -> ${evt.mode}`);
      } else if (evt.event === "api_error") {
        console.error(`[${new Date().toISOString()}] api_error:`, JSON.stringify(evt));
      }
    },
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 2;
}

async function cmdReply(flags, stateFile, ilinkClient) {
  const state = loadProfileState(stateFile);
  const toUserId = String(flags.to || state.lastUserId || state.userId || "");
  const text = flags["text-file"]
    ? fs.readFileSync(String(flags["text-file"]), "utf-8").trim()
    : String(flags.text || "");
  if (!text) throw new Error('Missing --text "..." or --text-file <path>');

  const session = state.sessions?.[toUserId];
  if (!isContextTokenValid(session)) {
    throw new Error(`Missing or expired (>24h) context_token for ${toUserId || "(unknown)"}.`);
  }
  const res = await ilinkClient.sendChunkedTextMessage({
    baseUrl: state.baseUrl || FIXED_BASE_URL,
    token: state.token,
    toUserId,
    contextToken: session.contextToken,
    text,
  });
  console.log(JSON.stringify({ ok: true, to: toUserId, ...res }, null, 2));
}

async function cmdServe(flags, profile, stateFile, bindingsFile, ilinkClient, orcaBridge) {
  const bindings = loadBindings(bindingsFile);
  const binding = getProfileBinding(bindings, profile);
  if (!binding) {
    throw new Error(
      `Profile "${profile}" has no binding in ${bindingsFile}. Run \`bind\` first.`,
    );
  }
  const backend = normalizeBackendKind(binding.backend || "local");
  if (backend === "grok") {
    throw new Error(
      `Profile "${profile}" is backend=grok. Use \`listen\` (sleepable state machine) instead of \`serve\`.`,
    );
  }

  const lockFile = path.join(path.dirname(stateFile), "daemon.lock");
  const lock = acquireDaemonLock(lockFile, { profile });
  if (!lock.acquired) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          alreadyRunning: true,
          profile,
          holderPid: lock.holderPid,
          lockFile,
        },
        null,
        2,
      ),
    );
    return;
  }

  const pollTimeoutMs = Number(flags["timeout-ms"] || DEFAULT_LONG_POLL_TIMEOUT_MS);
  const daemon = new BridgeDaemon({
    profile,
    stateFile,
    binding,
    ilinkClient,
    orcaBridge,
    pollTimeoutMs,
    onEvent: (evt) => {
      console.error(`[${new Date().toISOString()}] ${JSON.stringify(evt)}`);
    },
  });

  const handleStop = () => daemon.stop();
  process.on("SIGINT", handleStop);
  process.on("SIGTERM", handleStop);
  try {
    console.error(
      `WeChat-Bot serving profile="${profile}" (pid=${process.pid}) -> ${binding.kind}:${binding.botName || binding.sessionId}`,
    );
    const result = await daemon.run();
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 2;
  } finally {
    process.off("SIGINT", handleStop);
    process.off("SIGTERM", handleStop);
    lock.release();
  }
}

function cmdAutoStart(flags, profile, stateFile) {
  const action = flags.action || "status";
  const cliPath = fileURLToPath(import.meta.url);
  const commonOpts = {
    profile,
    cliPath,
    orcaBin: DEFAULT_ORCA_BIN,
  };
  if (action === "install") {
    const dryRun = Boolean(flags["dry-run"]);
    const res = installAutoStart(commonOpts, { dryRun });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (action === "uninstall") {
    const res = uninstallAutoStart(commonOpts);
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const lockFile = path.join(path.dirname(stateFile), "daemon.lock");
  const lock = readLockInfo(lockFile);
  const daemonAlive = lock?.pid ? isProcessAlive(lock.pid) : false;
  const service = queryAutoStartStatus(commonOpts);
  console.log(
    JSON.stringify(
      {
        profile,
        daemonAlive,
        daemonPid: daemonAlive ? lock.pid : null,
        service,
      },
      null,
      2,
    ),
  );
}

function printUsage() {
  console.log(`Usage: node src/cli.mjs <command> [options]

Backends:
  local   Always-on desktop bots (e.g. Orca). Prefer serve + autostart + MCP reply.
  grok    Sleepable cloud bots. Prefer listen (chatting→waiting→offline) + 20m routine.

Commands:
  qr                               Fetch QR URL without saving state
  login-start [--profile <slug>] [--watch-bg]
                                   Non-blocking QR; optional background login-wait
  login-wait  [--profile <slug>] [--timeout-sec 120] [--verify-code <digits>]
                                   Poll QR confirmation without blocking prompt
  login       [--profile <slug>]   Interactive QR login for a profile
  bots                             List local Orca Bots / Chat Sessions and saved profiles
  bind        --profile <slug> (--bot <name> | --session <id> | --backend grok)
              [--backend local|grok] [--allow <uid1,uid2>] [--chat <id|new>]
                                   Bind a WeChat profile to a backend target
  status      [--profile <slug>]   Show profile & binding status
  pull        [--profile <slug>] [--set-mode chatting|waiting|offline]
                                   One-shot getupdates poll
  reply       [--profile <slug>] --text "..." [--to <uid>]
                                   Send a text reply via latest valid context_token
  listen      [--profile <slug>] [--chat-sec 120] [--wait-sec 600] [--wait-interval-sec 60]
                                   Grok-style 3-state listener for sleepable bots
  serve       [--profile <slug>]   Local always-on long-poll daemon (single-instance lock)
  autostart   --action install|uninstall|status [--profile <slug>] [--dry-run]
                                   OS auto-start for local backends`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const profile = normalizeProfileSlug(flags.profile || process.env.WECHAT_BOT_PROFILE || "default");
  const stateFile = resolveProfileStatePath({ stateFlag: flags.state, profileFlag: profile });
  const bindingsFile = resolveBindingsPath({ bindingsFlag: flags.bindings });
  const ilinkClient = createILinkClient();
  const orcaBridge = createOrcaBridge();

  switch (cmd) {
    case "qr": {
      const qr = await ilinkClient.fetchQrCode({ botType: String(flags["bot-type"] || DEFAULT_BOT_TYPE) });
      const present = buildQrPresentment(qr.qrcode_img_content);
      console.log(JSON.stringify({ ...qr, ...present }, null, 2));
      break;
    }
    case "login-start":
      await cmdLoginStart(flags, stateFile, ilinkClient);
      break;
    case "login-wait":
      await cmdLoginWait(flags, stateFile, ilinkClient);
      break;
    case "login":
      await cmdLogin(flags, stateFile, ilinkClient);
      break;
    case "bots":
      await cmdBots(orcaBridge);
      break;
    case "bind":
      cmdBind(flags, profile, bindingsFile);
      break;
    case "status":
      cmdStatus(profile, stateFile, bindingsFile);
      break;
    case "pull":
      await cmdPull(flags, stateFile, ilinkClient);
      break;
    case "reply":
      await cmdReply(flags, stateFile, ilinkClient);
      break;
    case "listen":
      await cmdListen(flags, stateFile, ilinkClient);
      break;
    case "serve":
      await cmdServe(flags, profile, stateFile, bindingsFile, ilinkClient, orcaBridge);
      break;
    case "autostart":
      cmdAutoStart(flags, profile, stateFile);
      break;
    default:
      printUsage();
      if (cmd && cmd !== "--help" && cmd !== "-h") {
        process.exitCode = 1;
      }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("ERROR:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
