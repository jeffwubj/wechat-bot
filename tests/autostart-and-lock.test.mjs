import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  installAutoStart,
  planAutoStart,
  queryAutoStartStatus,
  uninstallAutoStart,
} from "../src/autostart.mjs";
import { acquireDaemonLock, readLockInfo } from "../src/daemon-lock.mjs";

test("acquireDaemonLock prevents concurrent instances and cleans stale dead-PID locks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-lock-"));
  const lockFile = path.join(tmpDir, "daemon.lock");

  const lock1 = acquireDaemonLock(lockFile, {
    profile: "ranger",
    pid: 11111,
    isAliveFn: (pid) => pid === 11111,
  });
  assert.equal(lock1.acquired, true);
  assert.equal(readLockInfo(lockFile).pid, 11111);

  // While pid 11111 is alive, a second acquire fails cleanly.
  const lock2 = acquireDaemonLock(lockFile, {
    profile: "ranger",
    pid: 22222,
    isAliveFn: (pid) => pid === 11111,
  });
  assert.equal(lock2.acquired, false);
  assert.equal(lock2.holderPid, 11111);

  // Simulate pid 11111 crashed without releasing lock; pid 33333 should reclaim it.
  const lock3 = acquireDaemonLock(lockFile, {
    profile: "ranger",
    pid: 33333,
    isAliveFn: () => false,
  });
  assert.equal(lock3.acquired, true);
  assert.equal(readLockInfo(lockFile).pid, 33333);

  lock3.release();
  assert.equal(fs.existsSync(lockFile), false);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("planAutoStart generates valid macOS launchd plist and Windows schtasks + VBS wrapper", () => {
  const macPlan = planAutoStart({
    platform: "darwin",
    profile: "Ranger",
    nodeBin: "/usr/local/bin/node",
    cliPath: "/Users/alice/wechat-bot/src/cli.mjs",
    homeDir: "/Users/alice",
    env: {},
    orcaBin: "/Applications/Orca.app/Contents/Resources/bin/orca",
  });
  assert.equal(macPlan.kind, "launchd");
  assert.equal(macPlan.label, "com.wechatbot.bridge.ranger");
  assert.match(macPlan.files[0].path, /LaunchAgents\/com\.wechatbot\.bridge\.ranger\.plist$/);
  assert.match(macPlan.files[0].content, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(macPlan.files[0].content, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(macPlan.files[0].content, /<string>--profile<\/string>\s*<string>ranger<\/string>/);

  const winPlan = planAutoStart({
    platform: "win32",
    profile: "Ops Bot",
    nodeBin: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\Alice\\wechat-bot\\src\\cli.mjs",
    homeDir: "C:\\Users\\Alice",
    env: { WECHAT_BOT_HOME: "C:\\Users\\Alice\\.wechat-bot" },
    orcaBin: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe",
  });
  assert.equal(winPlan.kind, "schtasks");
  assert.equal(winPlan.taskName, "WeChat-Bot-ops-bot");
  assert.equal(winPlan.files.length, 2);
  assert.match(winPlan.files[0].content, /if %EXIT_CODE% EQU 2 goto :eof/);
  assert.match(winPlan.files[1].content, /WshShell\.Run/);
  assert.equal(winPlan.installCommands[0][0], "schtasks");
  assert.ok(winPlan.installCommands[0][1].includes("ONLOGON"));
});

test("installAutoStart, queryAutoStartStatus, and uninstallAutoStart manage files and commands cleanly", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-autostart-"));
  const executed = [];
  const execFn = (cmd, args) => {
    executed.push([cmd, args]);
    return { code: 0, stdout: "active", stderr: "" };
  };

  const opts = {
    platform: "darwin",
    profile: "test-bot",
    nodeBin: "/usr/local/bin/node",
    cliPath: "/tmp/cli.mjs",
    homeDir: tmpHome,
    env: { WECHAT_BOT_HOME: path.join(tmpHome, ".wechat-bot") },
  };

  const installed = installAutoStart(opts, { execFn });
  assert.equal(installed.ok, true);
  assert.equal(fs.existsSync(installed.plan.files[0].path), true);
  assert.equal(executed.length, 3);

  const status = queryAutoStartStatus(opts, { execFn });
  assert.equal(status.active, true);
  assert.equal(status.filesPresent[0].exists, true);

  uninstallAutoStart(opts, { execFn });
  assert.equal(fs.existsSync(installed.plan.files[0].path), false);

  fs.rmSync(tmpHome, { recursive: true, force: true });
});
