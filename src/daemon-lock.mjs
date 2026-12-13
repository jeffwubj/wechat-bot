/**
 * Cross-platform single-instance lockfile for WeChat-Bot profile daemons.
 * Prevents duplicate long-poll processes across OS auto-start, Automation watchdogs, and manual runs.
 */

import fs from "node:fs";
import path from "node:path";

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user/elevation; ESRCH means dead.
    return err?.code === "EPERM";
  }
}

export function readLockInfo(lockFile) {
  if (!fs.existsSync(lockFile)) return null;
  try {
    const raw = fs.readFileSync(lockFile, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function acquireDaemonLock(
  lockFile,
  { profile = "default", pid = process.pid, isAliveFn = isProcessAlive, nowFn = Date.now } = {},
) {
  const dir = path.dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const payload = JSON.stringify(
    {
      pid,
      profile,
      platform: process.platform,
      startedAtIso: new Date(nowFn()).toISOString(),
    },
    null,
    2,
  );

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, `${payload}\n`, "utf-8");
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        lockFile,
        pid,
        release() {
          if (released) return;
          released = true;
          const current = readLockInfo(lockFile);
          if (!current || current.pid === pid) {
            try {
              fs.unlinkSync(lockFile);
            } catch {
              // ignore already removed
            }
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = readLockInfo(lockFile);
      if (existing?.pid && isAliveFn(existing.pid)) {
        return {
          acquired: false,
          lockFile,
          holderPid: existing.pid,
          holderStartedAtIso: existing.startedAtIso ?? null,
          release() {},
        };
      }
      // Stale lock from a crashed process — remove and retry once.
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore race
      }
    }
  }

  const holder = readLockInfo(lockFile);
  return {
    acquired: false,
    lockFile,
    holderPid: holder?.pid ?? null,
    holderStartedAtIso: holder?.startedAtIso ?? null,
    release() {},
  };
}
