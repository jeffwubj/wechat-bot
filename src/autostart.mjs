/**
 * Cross-platform auto-start descriptor & installer for WeChat-Bot daemon:
 *   - macOS (`darwin`): launchd LaunchAgent (`~/Library/LaunchAgents/com.wechatbot.bridge.<slug>.plist`)
 *   - Windows (`win32`): Task Scheduler (`schtasks`) + silent VBS launcher wrapper
 *   - Linux (`linux`): systemd user service (`~/.config/systemd/user/wechatbot-bridge-<slug>.service`)
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeProfileSlug, resolveWeChatBotHome } from "./store.mjs";

function escapeXml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function escapeVbsString(str) {
  return String(str).replaceAll('"', '""');
}

export function buildLaunchdLabel(profile) {
  return `com.wechatbot.bridge.${normalizeProfileSlug(profile)}`;
}

export function buildWindowsTaskName(profile) {
  return `WeChat-Bot-${normalizeProfileSlug(profile)}`;
}

export function renderLaunchdPlist({
  profile,
  nodeBin = process.execPath,
  cliPath,
  wechatBotHome,
  orcaBin,
  logDir,
}) {
  const slug = normalizeProfileSlug(profile);
  const label = buildLaunchdLabel(slug);
  const stdoutPath = path.join(logDir, "daemon.out.log");
  const stderrPath = path.join(logDir, "daemon.err.log");

  const envEntries = [`    <key>WECHAT_BOT_HOME</key>`, `    <string>${escapeXml(wechatBotHome)}</string>`];
  if (orcaBin) {
    envEntries.push(`    <key>ORCA_BIN</key>`, `    <string>${escapeXml(orcaBin)}</string>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(nodeBin)}</string>
    <string>${escapeXml(cliPath)}</string>
    <string>serve</string>
    <string>--profile</string>
    <string>${escapeXml(slug)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envEntries.join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrPath)}</string>
</dict>
</plist>
`;
}

export function renderWindowsLaunchCmd({
  profile,
  nodeBin = process.execPath,
  cliPath,
  wechatBotHome,
  orcaBin,
  logDir,
}) {
  const slug = normalizeProfileSlug(profile);
  const logFile = path.join(logDir, "daemon.log");
  const lines = [
    "@echo off",
    "setlocal",
    `set "WECHAT_BOT_HOME=${wechatBotHome}"`,
  ];
  if (orcaBin) {
    lines.push(`set "ORCA_BIN=${orcaBin}"`);
  }
  lines.push(
    ":loop",
    `"${nodeBin}" "${cliPath}" serve --profile "${slug}" >> "${logFile}" 2>&1`,
    "set EXIT_CODE=%ERRORLEVEL%",
    "if %EXIT_CODE% EQU 0 goto :eof",
    "if %EXIT_CODE% EQU 2 goto :eof",
    "timeout /t 10 /nobreak >nul",
    "goto loop",
  );
  return `${lines.join("\r\n")}\r\n`;
}

export function renderWindowsHiddenVbs(cmdPath) {
  return `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run """${escapeVbsString(cmdPath)}""", 0, False\r\n`;
}

export function renderSystemdUserUnit({
  profile,
  nodeBin = process.execPath,
  cliPath,
  wechatBotHome,
  orcaBin,
}) {
  const slug = normalizeProfileSlug(profile);
  const envLines = [`Environment="WECHAT_BOT_HOME=${wechatBotHome}"`];
  if (orcaBin) {
    envLines.push(`Environment="ORCA_BIN=${orcaBin}"`);
  }
  return `[Unit]
Description=WeChat-Bot WeChat Bridge (${slug})
After=network-online.target

[Service]
Type=simple
${envLines.join("\n")}
ExecStart="${nodeBin}" "${cliPath}" serve --profile "${slug}"
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function defaultExec(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf-8", shell: false });
  return {
    code: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

export function planAutoStart({
  platform = process.platform,
  profile = "default",
  nodeBin = process.execPath,
  cliPath,
  env = process.env,
  homeDir = os.homedir(),
  orcaBin,
} = {}) {
  const slug = normalizeProfileSlug(profile);
  const wechatBotHome = resolveWeChatBotHome({ env, homeDir });
  const profileDir = path.join(wechatBotHome, "profiles", slug);

  if (platform === "darwin") {
    const label = buildLaunchdLabel(slug);
    const plistPath = path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`);
    const content = renderLaunchdPlist({
      profile: slug,
      nodeBin,
      cliPath,
      wechatBotHome,
      orcaBin,
      logDir: profileDir,
    });
    const uid = typeof process.getuid === "function" ? process.getuid() : 501;
    return {
      platform,
      kind: "launchd",
      label,
      profileDir,
      files: [{ path: plistPath, content }],
      installCommands: [
        ["launchctl", ["bootout", `gui/${uid}`, plistPath]],
        ["launchctl", ["bootstrap", `gui/${uid}`, plistPath]],
        ["launchctl", ["kickstart", "-k", `gui/${uid}/${label}`]],
      ],
      uninstallCommands: [["launchctl", ["bootout", `gui/${uid}`, plistPath]]],
      statusCommand: ["launchctl", ["print", `gui/${uid}/${label}`]],
    };
  }

  if (platform === "win32") {
    const taskName = buildWindowsTaskName(slug);
    const cmdPath = path.join(profileDir, "run-daemon.cmd");
    const vbsPath = path.join(profileDir, "run-daemon.vbs");
    const cmdContent = renderWindowsLaunchCmd({
      profile: slug,
      nodeBin,
      cliPath,
      wechatBotHome,
      orcaBin,
      logDir: profileDir,
    });
    const vbsContent = renderWindowsHiddenVbs(cmdPath);
    return {
      platform,
      kind: "schtasks",
      taskName,
      profileDir,
      files: [
        { path: cmdPath, content: cmdContent },
        { path: vbsPath, content: vbsContent },
      ],
      installCommands: [
        [
          "schtasks",
          [
            "/Create",
            "/TN",
            taskName,
            "/SC",
            "ONLOGON",
            "/TR",
            `wscript.exe "${vbsPath}"`,
            "/F",
          ],
        ],
        ["schtasks", ["/Run", "/TN", taskName]],
      ],
      uninstallCommands: [["schtasks", ["/Delete", "/TN", taskName, "/F"]]],
      statusCommand: ["schtasks", ["/Query", "/TN", taskName, "/FO", "LIST"]],
    };
  }

  const serviceName = `wechatbot-bridge-${slug}.service`;
  const unitPath = path.join(homeDir, ".config", "systemd", "user", serviceName);
  const unitContent = renderSystemdUserUnit({
    profile: slug,
    nodeBin,
    cliPath,
    wechatBotHome,
    orcaBin,
  });
  return {
    platform,
    kind: "systemd-user",
    serviceName,
    profileDir,
    files: [{ path: unitPath, content: unitContent }],
    installCommands: [
      ["systemctl", ["--user", "daemon-reload"]],
      ["systemctl", ["--user", "enable", "--now", serviceName]],
    ],
    uninstallCommands: [["systemctl", ["--user", "disable", "--now", serviceName]]],
    statusCommand: ["systemctl", ["--user", "status", serviceName]],
  };
}

export function installAutoStart(options = {}, { execFn = defaultExec, dryRun = false } = {}) {
  const plan = planAutoStart(options);
  if (dryRun) {
    return { ok: true, dryRun: true, plan };
  }
  fs.mkdirSync(plan.profileDir, { recursive: true, mode: 0o700 });
  for (const file of plan.files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file.path, file.content, "utf-8");
  }
  const commandResults = [];
  for (const [cmd, args] of plan.installCommands) {
    const res = execFn(cmd, args);
    commandResults.push({ cmd, args, ...res });
  }
  return { ok: true, dryRun: false, plan, commandResults };
}

export function uninstallAutoStart(options = {}, { execFn = defaultExec } = {}) {
  const plan = planAutoStart(options);
  const commandResults = [];
  for (const [cmd, args] of plan.uninstallCommands) {
    commandResults.push({ cmd, args, ...execFn(cmd, args) });
  }
  for (const file of plan.files) {
    try {
      if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
    } catch {
      // ignore cleanup error
    }
  }
  return { ok: true, plan, commandResults };
}

export function queryAutoStartStatus(options = {}, { execFn = defaultExec } = {}) {
  const plan = planAutoStart(options);
  const filesPresent = plan.files.map((f) => ({ path: f.path, exists: fs.existsSync(f.path) }));
  const [cmd, args] = plan.statusCommand;
  const check = execFn(cmd, args);
  return {
    kind: plan.kind,
    platform: plan.platform,
    filesPresent,
    active: check.code === 0,
    exitCode: check.code,
    output: (check.stdout || check.stderr || "").trim(),
  };
}
