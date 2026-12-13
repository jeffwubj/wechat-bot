import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MCP_PROTOCOL_VERSION, handleJsonRpcMessage } from "../src/mcp-reply-server.mjs";
import { loadProfileState, saveProfileState } from "../src/store.mjs";

test("MCP server initializes, lists we_send_reply, and sends chunked reply via profile state", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-mcp-"));
  const stateFile = path.join(tmpDir, "state.json");
  const nowMs = 1_700_000_000_000;
  saveProfileState(
    {
      token: "bot_tok",
      lastUserId: "owner@im.wechat",
      sessions: {
        "owner@im.wechat": { contextToken: "ctx_live", updatedAtMs: nowMs - 5000 },
      },
      history: [],
    },
    stateFile,
  );

  const sentPayloads = [];
  const deps = {
    stateFile,
    nowFn: () => nowMs,
    ilinkClient: {
      sendChunkedTextMessage: async (args) => {
        sentPayloads.push(args);
        return { chunks: 1, messageIds: ["wx_msg_99"] };
      },
    },
  };

  const initResp = await handleJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize" }, deps);
  assert.equal(initResp.result.protocolVersion, MCP_PROTOCOL_VERSION);

  const listResp = await handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
  assert.equal(listResp.result.tools[0].name, "we_send_reply");

  const callResp = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "we_send_reply", arguments: { text: "任务已完成 ✅" } },
    },
    deps,
  );

  assert.equal(callResp.result.isError, undefined);
  assert.equal(sentPayloads[0].toUserId, "owner@im.wechat");
  assert.equal(sentPayloads[0].contextToken, "ctx_live");
  assert.equal(loadProfileState(stateFile).history.at(-1).text, "任务已完成 ✅");

  // Expired context_token (>24h) must return an explicit tool error.
  const expiredResp = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "we_send_reply", arguments: { text: "迟到消息" } },
    },
    { ...deps, nowFn: () => nowMs + 25 * 60 * 60 * 1000 },
  );
  assert.equal(expiredResp.result.isError, true);
  assert.match(expiredResp.result.content[0].text, /expired/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});
