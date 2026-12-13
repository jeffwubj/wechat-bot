/**
 * Multi-bot profile state, cursor/context_token persistence, and backend bindings.
 * Each profile is isolated under `<home>/.wechat-bot/profiles/<slug>/state.json`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FIXED_BASE_URL, extractInboundText } from "./ilink-client.mjs";

const MAX_HISTORY_ITEMS = 20;

export function normalizeProfileSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || slug.length > 48) {
    throw new Error(`Invalid profile name: ${String(raw)}`);
  }
  return slug;
}

export function resolveWeChatBotHome({ env = process.env, homeDir = os.homedir() } = {}) {
  if (env.WECHAT_BOT_HOME) return path.resolve(env.WECHAT_BOT_HOME);
  return path.join(homeDir, ".wechat-bot");
}

export function resolveProfileStatePath({
  stateFlag,
  profileFlag,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (stateFlag) return path.resolve(String(stateFlag));
  if (env.WECHAT_BOT_STATE_FILE) return path.resolve(env.WECHAT_BOT_STATE_FILE);
  const rawProfile = profileFlag || env.WECHAT_BOT_PROFILE || "default";
  const slug = normalizeProfileSlug(rawProfile);
  return path.join(resolveWeChatBotHome({ env, homeDir }), "profiles", slug, "state.json");
}

export function resolveBindingsPath({ bindingsFlag, env = process.env, homeDir = os.homedir() } = {}) {
  if (bindingsFlag) return path.resolve(String(bindingsFlag));
  if (env.WECHAT_BOT_BINDINGS_FILE) return path.resolve(env.WECHAT_BOT_BINDINGS_FILE);
  return path.join(resolveWeChatBotHome({ env, homeDir }), "bindings.json");
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpFile, filePath);
}

export function defaultRoute() {
  return {
    mode: "offline",
    lastMessageAtMs: 0,
    lastReplyAtMs: 0,
    modeChangedAtMs: 0,
  };
}

export function defaultProfileState() {
  return {
    baseUrl: FIXED_BASE_URL,
    getUpdatesBuf: "",
    sessions: {},
    history: [],
    status: "uninitialized",
    route: defaultRoute(),
  };
}

export function withRouteMode(state, mode, extra = {}, nowMs = Date.now()) {
  const prev = state?.route && typeof state.route === "object" ? state.route : defaultRoute();
  return {
    ...state,
    route: {
      ...prev,
      ...extra,
      mode,
      modeChangedAtMs: prev.mode === mode && prev.modeChangedAtMs ? prev.modeChangedAtMs : nowMs,
    },
  };
}

export function loadProfileState(stateFile) {
  const base = defaultProfileState();
  if (!fs.existsSync(stateFile)) return base;
  const parsed = JSON.parse(fs.readFileSync(stateFile, "utf-8"));
  return {
    ...base,
    ...parsed,
    sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {},
    history: Array.isArray(parsed.history) ? parsed.history : [],
    route: {
      ...defaultRoute(),
      ...(parsed.route && typeof parsed.route === "object" ? parsed.route : {}),
    },
  };
}

export function saveProfileState(state, stateFile) {
  writeJsonAtomic(stateFile, state);
}

export function appendHistory(history, entry, maxItems = MAX_HISTORY_ITEMS) {
  const list = Array.isArray(history) ? history : [];
  return [...list, entry].slice(-maxItems);
}

export function applyUpdatesToState(state, resp, nowMs = Date.now()) {
  let history = Array.isArray(state.history) ? [...state.history] : [];
  const next = {
    ...state,
    sessions: { ...(state.sessions || {}) },
    history,
  };
  if (typeof resp?.get_updates_buf === "string" && resp.get_updates_buf.length > 0) {
    next.getUpdatesBuf = resp.get_updates_buf;
  }

  const msgs = Array.isArray(resp?.msgs) ? resp.msgs : [];
  const normalized = [];
  for (const msg of msgs) {
    const fromUserId = msg.from_user_id || "";
    const contextToken = msg.context_token || "";
    const text = extractInboundText(msg);
    if (fromUserId && contextToken) {
      next.sessions[fromUserId] = {
        ...(next.sessions[fromUserId] || {}),
        contextToken,
        updatedAtMs: nowMs,
        updatedAtIso: new Date(nowMs).toISOString(),
        lastMessageId: msg.message_id ?? null,
      };
      next.lastUserId = fromUserId;
    }
    if (text) {
      history = appendHistory(history, {
        role: "user",
        userId: fromUserId,
        ts: new Date(msg.create_time_ms || nowMs).toISOString(),
        text,
      });
    }
    normalized.push({
      message_id: msg.message_id ?? null,
      seq: msg.seq ?? null,
      from_user_id: fromUserId,
      message_type: msg.message_type ?? null,
      create_time_ms: msg.create_time_ms ?? null,
      context_token: contextToken,
      text,
    });
  }
  next.history = history;
  return { state: next, messages: normalized };
}

export function loadBindings(bindingsFile) {
  if (!fs.existsSync(bindingsFile)) {
    return { version: 1, profiles: {} };
  }
  const parsed = JSON.parse(fs.readFileSync(bindingsFile, "utf-8"));
  return {
    version: 1,
    profiles: parsed?.profiles && typeof parsed.profiles === "object" ? parsed.profiles : {},
  };
}

export function saveBindings(bindings, bindingsFile) {
  writeJsonAtomic(bindingsFile, {
    version: 1,
    profiles: bindings?.profiles && typeof bindings.profiles === "object" ? bindings.profiles : {},
  });
}

export function getProfileBinding(bindings, rawProfile) {
  const slug = normalizeProfileSlug(rawProfile);
  return bindings?.profiles?.[slug] ?? null;
}

export function upsertProfileBinding(bindings, rawProfile, patch) {
  const slug = normalizeProfileSlug(rawProfile);
  const existing = bindings?.profiles?.[slug] ?? {
    profile: slug,
    backend: "local",
    kind: "bot",
    allowedUsers: [],
    allowAll: false,
    userChats: {},
  };
  const updated = {
    ...existing,
    ...patch,
    profile: slug,
    backend: patch.backend || existing.backend || "local",
    allowedUsers: Array.isArray(patch.allowedUsers ?? existing.allowedUsers)
      ? [...new Set((patch.allowedUsers ?? existing.allowedUsers).map((u) => String(u).trim()).filter(Boolean))]
      : [],
    userChats: {
      ...(existing.userChats || {}),
      ...(patch.userChats || {}),
    },
  };
  return {
    version: 1,
    profiles: {
      ...(bindings?.profiles || {}),
      [slug]: updated,
    },
  };
}

export function listSavedProfiles({ env = process.env, homeDir = os.homedir() } = {}) {
  const profilesDir = path.join(resolveWeChatBotHome({ env, homeDir }), "profiles");
  if (!fs.existsSync(profilesDir)) return [];
  return fs
    .readdirSync(profilesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}
