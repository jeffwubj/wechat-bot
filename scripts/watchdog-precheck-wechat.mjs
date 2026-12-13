#!/usr/bin/env node
/** Compatibility shim for older Local installs. Prefer watchdog-precheck.mjs --profile <slug>. */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const child = spawnSync(
  process.execPath,
  [path.join(here, "watchdog-precheck.mjs"), "--profile", "wechat"],
  { stdio: "inherit", env: process.env },
);
process.exit(child.status ?? 0);
