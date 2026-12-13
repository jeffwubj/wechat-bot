import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/watchdog-precheck.mjs",
);

function runPrecheck({ home, profile, extraArgs = [] }) {
  return spawnSync(process.execPath, [script, "--profile", profile, ...extraArgs], {
    env: { ...process.env, WECHAT_BOT_HOME: home },
    encoding: "utf8",
  });
}

test("watchdog-precheck exits 0 when profile missing or stale_token", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-wd-"));
  const missing = runPrecheck({ home, profile: "ghost" });
  assert.equal(missing.status, 0);

  const dir = path.join(home, "profiles", "ranger");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ status: "stale_token" }));
  const stale = runPrecheck({ home, profile: "ranger" });
  assert.equal(stale.status, 0);

  fs.rmSync(home, { recursive: true, force: true });
});

test("watchdog-precheck exits 1 when daemon.lock pid is alive", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-wd-"));
  const dir = path.join(home, "profiles", "ranger");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ status: "connected", token: "t" }));
  fs.writeFileSync(
    path.join(dir, "daemon.lock"),
    JSON.stringify({ pid: process.pid, profile: "ranger" }),
  );

  const alive = runPrecheck({ home, profile: "ranger" });
  assert.equal(alive.status, 1);

  fs.writeFileSync(
    path.join(dir, "daemon.lock"),
    JSON.stringify({ pid: 999_999_999, profile: "ranger" }),
  );
  const dead = runPrecheck({ home, profile: "ranger" });
  assert.equal(dead.status, 0);

  fs.rmSync(home, { recursive: true, force: true });
});
