#!/usr/bin/env node
/**
 * Orca automation --precheck for Local WeChat-Bot serve.
 *
 * Exit 0 → run the watchdog turn (daemon missing/dead or login stale).
 * Exit 1 → skip (daemon alive and token looks fine).
 *
 * Usage:
 *   node scripts/watchdog-precheck.mjs --profile <slug>
 *   node scripts/watchdog-precheck.mjs <slug>
 *
 * Keep this as a file — do not inline as `node -e "…"` in automations create;
 * shell/Orca quoting routinely mangles the one-liner.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function parseProfile(argv) {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--profile" && args[i + 1]) return String(args[i + 1]).trim();
    if (args[i].startsWith("--profile=")) return args[i].slice("--profile=".length).trim();
  }
  const positional = args.find((a) => a && !a.startsWith("-"));
  return positional ? String(positional).trim() : "";
}

function normalizeSlug(raw) {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || slug.length > 64) {
    console.error("watchdog-precheck: pass --profile <slug>");
    process.exit(0); // fail open → let the watchdog turn inspect
  }
  return slug;
}

const slug = normalizeSlug(parseProfile(process.argv));
const home = process.env.WECHAT_BOT_HOME || path.join(os.homedir(), ".wechat-bot");
const dir = path.join(home, "profiles", slug);

try {
  const statePath = path.join(dir, "state.json");
  if (!fs.existsSync(statePath)) process.exit(0);
  const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (st.status === "stale_token") process.exit(0);

  const lockPath = path.join(dir, "daemon.lock");
  if (!fs.existsSync(lockPath)) process.exit(0);
  const lk = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  if (!lk?.pid) process.exit(0);
  process.kill(lk.pid, 0);
  process.exit(1); // alive → skip automation
} catch {
  process.exit(0); // missing/unreadable/dead → run watchdog
}
