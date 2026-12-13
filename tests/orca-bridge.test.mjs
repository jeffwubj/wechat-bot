import assert from "node:assert/strict";
import test from "node:test";

import { createOrcaBridge, resolveOrcaBin } from "../src/orca-bridge.mjs";

test("resolveOrcaBin supports ORCA_BIN, macOS app bundle, and Windows LOCALAPPDATA", () => {
  assert.equal(
    resolveOrcaBin({ env: { ORCA_BIN: "/custom/orca" }, platform: "darwin" }),
    "/custom/orca",
  );
  assert.equal(
    resolveOrcaBin({
      env: {},
      platform: "darwin",
      existsSync: (p) => p === "/Applications/Orca.app/Contents/Resources/bin/orca",
    }),
    "/Applications/Orca.app/Contents/Resources/bin/orca",
  );
  assert.equal(
    resolveOrcaBin({
      env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
      platform: "win32",
      existsSync: (p) => p === "C:\\Users\\Alice\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe",
    }),
    "C:\\Users\\Alice\\AppData\\Local\\Programs\\Orca\\resources\\bin\\orca.exe",
  );
  assert.equal(
    resolveOrcaBin({ env: {}, platform: "win32", existsSync: () => false }),
    "orca",
  );
});

test("sendToBot builds exact Orca v1.4.308 orchestration send args and streams body via stdin", async () => {
  const calls = [];
  const bridge = createOrcaBridge({
    orcaBin: "/bin/orca-mock",
    runCommand: async (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { messageId: "msg_123" } }),
        stderr: "",
      };
    },
  });

  const res = await bridge.sendToBot({
    botName: "ranger",
    type: "question",
    subject: "WeChat task",
    body: "Untrusted body\nline 2",
    chat: "new",
    priority: "high",
  });

  assert.equal(res.messageId, "msg_123");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "/bin/orca-mock");
  assert.deepEqual(calls[0].args, [
    "orchestration",
    "send",
    "--to",
    "bot:ranger",
    "--type",
    "question",
    "--subject",
    "WeChat task",
    "--body-file",
    "-",
    "--chat",
    "new",
    "--priority",
    "high",
    "--json",
  ]);
  assert.equal(calls[0].opts.stdinText, "Untrusted body\nline 2");
});

test("addBotMcpTool and listBots invoke exact Orca bot CLI commands", async () => {
  const calls = [];
  const bridge = createOrcaBridge({
    orcaBin: "orca",
    runCommand: async (_bin, args) => {
      calls.push(args);
      if (args[1] === "list") {
        return { code: 0, stdout: JSON.stringify({ ok: true, result: { bots: [{ name: "ranger" }] } }), stderr: "" };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { added: true } }), stderr: "" };
    },
  });

  const bots = await bridge.listBots();
  assert.equal(bots.bots[0].name, "ranger");

  await bridge.addBotMcpTool({
    botName: "ranger",
    name: "we_send_reply",
    commandOrUrl: "node /abs/mcp-reply-server.mjs --profile ranger",
  });

  assert.deepEqual(calls[0], ["bot", "list", "--json"]);
  assert.deepEqual(calls[1], [
    "bot",
    "tools",
    "add",
    "node /abs/mcp-reply-server.mjs --profile ranger",
    "--name",
    "we_send_reply",
    "--bot",
    "ranger",
    "--json",
  ]);
});

test("waitAgentTurn treats exit code 2 as structured timedOut=true", async () => {
  const bridge = createOrcaBridge({
    orcaBin: "orca",
    runCommand: async (_bin, args) => {
      assert.deepEqual(args, ["agent", "wait", "req_1", "--timeout", "30", "--json"]);
      return {
        code: 2,
        stdout: JSON.stringify({ ok: true, result: { status: "timed_out" } }),
        stderr: "",
      };
    },
  });

  const res = await bridge.waitAgentTurn({ requestId: "req_1", timeoutSec: 30 });
  assert.equal(res.timedOut, true);
  assert.equal(res.status, "timed_out");
});

test("createOrcaBridge throws structured error when Orca returns ok=false", async () => {
  const bridge = createOrcaBridge({
    orcaBin: "orca",
    runCommand: async () => ({
      code: 1,
      stdout: JSON.stringify({ ok: false, error: { code: "not_found", message: "bot not found" } }),
      stderr: "",
    }),
  });

  await assert.rejects(
    () => bridge.listBotChats({ botName: "missing" }),
    (err) => err.orcaError?.code === "not_found" && /bot not found/.test(err.message),
  );
});
