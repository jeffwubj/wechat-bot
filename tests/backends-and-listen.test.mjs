import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  assertBackendReady,
  describeBackend,
  normalizeBackendKind,
} from "../src/backends.mjs";
import { listenWithStateMachine } from "../src/listen.mjs";
import { saveProfileState } from "../src/store.mjs";

test("normalizeBackendKind maps aliases and rejects unknown", () => {
  assert.equal(normalizeBackendKind("orca"), "local");
  assert.equal(normalizeBackendKind("grokbot"), "grok");
  assert.throws(() => normalizeBackendKind("muse"), /Unknown backend/);
  assert.throws(() => normalizeBackendKind("chatgpt"), /Unknown backend/);
  assert.equal(assertBackendReady("local"), "local");
  assert.equal(describeBackend("local").wakeModel, "resident");
  assert.equal(describeBackend("grok").wakeModel, "sleepable");
});

test("listenWithStateMachine upgrades chatting→waiting→offline with no messages", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-listen-"));
  const stateFile = path.join(tmp, "state.json");
  saveProfileState(
    {
      token: "tok",
      baseUrl: "https://ilinkai.weixin.qq.com",
      getUpdatesBuf: "",
      sessions: {},
      history: [],
      status: "connected",
    },
    stateFile,
  );

  let polls = 0;
  const modes = [];
  const fakeClient = {
    async getUpdates() {
      polls += 1;
      return { ret: 0, msgs: [], get_updates_buf: `buf-${polls}`, timed_out: true };
    },
  };

  const res = await listenWithStateMachine({
    stateFile,
    ilinkClient: fakeClient,
    chatSec: 0.05,
    waitSec: 0.08,
    waitIntervalSec: 0.02,
    pollTimeoutMs: 20,
    pullTimeoutMs: 20,
    sleepFn: async () => {},
    onEvent: (evt) => {
      if (evt.event === "mode") modes.push(evt.mode);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "offline");
  assert.equal(res.count, 0);
  assert.deepEqual(modes, ["chatting", "waiting", "offline"]);
  assert.ok(polls >= 2);
});

test("listenWithStateMachine returns chatting immediately when a message arrives", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-listen-msg-"));
  const stateFile = path.join(tmp, "state.json");
  saveProfileState(
    {
      token: "tok",
      baseUrl: "https://ilinkai.weixin.qq.com",
      getUpdatesBuf: "",
      sessions: {},
      history: [],
      status: "connected",
    },
    stateFile,
  );

  const fakeClient = {
    async getUpdates() {
      return {
        ret: 0,
        get_updates_buf: "next",
        msgs: [
          {
            from_user_id: "owner@im.wechat",
            context_token: "ctx",
            message_id: "1",
            create_time_ms: Date.now(),
            item_list: [{ type: 1, text_item: { text: "你好" } }],
          },
        ],
      };
    },
  };

  const res = await listenWithStateMachine({
    stateFile,
    ilinkClient: fakeClient,
    chatSec: 30,
    waitSec: 30,
    sleepFn: async () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "chatting");
  assert.equal(res.count, 1);
  assert.equal(res.messages[0].text, "你好");
});
