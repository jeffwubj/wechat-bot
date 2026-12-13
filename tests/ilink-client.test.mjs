import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  CONTEXT_TOKEN_TTL_MS,
  ILINK_APP_CLIENT_VERSION,
  ILINK_APP_ID,
  buildLoginChoiceCard,
  buildQrPresentment,
  extractInboundText,
  fetchQrCode,
  getUpdates,
  isContextTokenValid,
  isStaleTokenResponse,
  parseWeixinApiJson,
  pollQrStatus,
  sendChunkedTextMessage,
  sendTextMessage,
  splitTextChunks,
} from "../src/ilink-client.mjs";
import {
  applyUpdatesToState,
  loadProfileState,
  normalizeProfileSlug,
  resolveProfileStatePath,
  saveProfileState,
} from "../src/store.mjs";

test("parseWeixinApiJson preserves uint64 IDs as exact strings", () => {
  const raw = '{"ret":0,"msgs":[{"message_id":9223372036854775807,"msg_id":18446744073709551615,"seq":42}]}';
  const parsed = parseWeixinApiJson(raw);
  assert.equal(parsed.msgs[0].message_id, "9223372036854775807");
  assert.equal(parsed.msgs[0].msg_id, "18446744073709551615");
  assert.equal(parsed.msgs[0].seq, 42);
});

test("fetchQrCode and pollQrStatus follow iLink protocol headers and AbortError timeout", async () => {
  let captured;
  const qr = await fetchQrCode({
    localTokenList: ["tok_prev"],
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return new Response(
        JSON.stringify({ qrcode: "qr_1", qrcode_img_content: "https://liteapp.weixin.qq.com/q/1" }),
        { status: 200 },
      );
    },
  });
  assert.equal(qr.qrcode, "qr_1");
  assert.equal(captured.init.method, "POST");
  assert.match(captured.url, /ilink\/bot\/get_bot_qrcode\?bot_type=3$/);
  assert.equal(captured.init.headers["iLink-App-Id"], ILINK_APP_ID);
  assert.equal(captured.init.headers["iLink-App-ClientVersion"], ILINK_APP_CLIENT_VERSION);
  assert.deepEqual(JSON.parse(captured.init.body), { local_token_list: ["tok_prev"] });

  const abortRes = await pollQrStatus({
    qrcode: "qr_1",
    fetchImpl: async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    },
  });
  assert.equal(abortRes.status, "wait");
});

test("buildQrPresentment turns iLink URL into markdown image card fields", () => {
  const url = "https://liteapp.weixin.qq.com/q/abc?qrcode=1&bot_type=3";
  const present = buildQrPresentment(url);
  assert.equal(present.qrcode_url, url);
  assert.match(present.qr_image_url, /^https:\/\/api\.qrserver\.com\/v1\/create-qr-code\//);
  assert.match(present.qr_image_url, /data=https%3A%2F%2Fliteapp\.weixin\.qq\.com/);
  assert.equal(present.qr_markdown, `![WeChat login QR](${present.qr_image_url})`);
  assert.match(present.user_hint, /scan the QR image/);
});

test("buildLoginChoiceCard always exposes Refresh QR for expiry recovery", () => {
  const ready = buildLoginChoiceCard("ready");
  assert.equal(ready.primary, "scanned");
  assert.deepEqual(
    ready.options.map((o) => o.id),
    ["scanned", "refresh_qr", "verify_code"],
  );

  const expired = buildLoginChoiceCard("expired");
  assert.equal(expired.primary, "refresh_qr");
  assert.equal(expired.options[0].id, "refresh_qr");
  assert.equal(expired.options[0].next, "login-start");

  const timedOut = buildLoginChoiceCard("timeout");
  assert.equal(timedOut.primary, "refresh_qr");
});

test("getUpdates handles AbortError as timed_out=true and preserves cursor", async () => {
  const res = await getUpdates({
    token: "bot_tok",
    getUpdatesBuf: "cursor_v1",
    fetchImpl: async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    },
  });
  assert.equal(res.ret, 0);
  assert.equal(res.timed_out, true);
  assert.equal(res.get_updates_buf, "cursor_v1");
  assert.deepEqual(res.msgs, []);
});

test("applyUpdatesToState persists cursor, context_token, and extracts inbound items", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wechat-bot-store-"));
  const stateFile = path.join(tmpDir, "state.json");
  const initial = loadProfileState(stateFile);
  const resp = {
    ret: 0,
    get_updates_buf: "buf_next",
    msgs: [
      {
        message_id: "9007199254740993",
        from_user_id: "alice@im.wechat",
        context_token: "ctx_alice_1",
        create_time_ms: 1_700_000_000_000,
        item_list: [
          { type: 1, text_item: { text: "查看 PR 状态" } },
          { type: 3, voice_item: { text: "补充语音" } },
        ],
      },
    ],
  };

  const { state: next, messages } = applyUpdatesToState(initial, resp, 1_700_000_001_000);
  saveProfileState(next, stateFile);
  const reloaded = loadProfileState(stateFile);

  assert.equal(reloaded.getUpdatesBuf, "buf_next");
  assert.equal(reloaded.lastUserId, "alice@im.wechat");
  assert.equal(reloaded.sessions["alice@im.wechat"].contextToken, "ctx_alice_1");
  assert.equal(messages[0].text, "查看 PR 状态\n[voice] 补充语音");
  assert.equal(
    extractInboundText({ item_list: [{ type: 4, file_item: { file_name: "spec.pdf" } }] }),
    "[file: spec.pdf]",
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("sendTextMessage detects errcode=-14 stale token and isContextTokenValid enforces 24h TTL", async () => {
  assert.equal(
    isContextTokenValid({ contextToken: "ctx", updatedAtMs: 1_000_000 }, 1_000_000 + CONTEXT_TOKEN_TTL_MS),
    true,
  );
  assert.equal(
    isContextTokenValid({ contextToken: "ctx", updatedAtMs: 1_000_000 }, 1_000_000 + CONTEXT_TOKEN_TTL_MS + 1),
    false,
  );
  assert.equal(isStaleTokenResponse({ ret: 0, errcode: -14 }), true);

  await assert.rejects(
    () =>
      sendTextMessage({
        token: "tok",
        toUserId: "u@im.wechat",
        contextToken: "ctx",
        text: "hello",
        fetchImpl: async () =>
          new Response(JSON.stringify({ ret: 0, errcode: -14, errmsg: "stale" }), { status: 200 }),
      }),
    (err) => err.staleToken === true && /errcode=-14/.test(err.message),
  );
});

test("splitTextChunks & sendChunkedTextMessage split long replies cleanly", async () => {
  const longText = `${"段落一。".repeat(30)}\n\n${"段落二。".repeat(30)}`;
  const chunks = splitTextChunks(longText, 140);
  assert.equal(chunks.length, 2);

  let sentCount = 0;
  const res = await sendChunkedTextMessage({
    token: "tok",
    toUserId: "u@im.wechat",
    contextToken: "ctx",
    text: longText,
    maxChars: 140,
    fetchImpl: async () => {
      sentCount++;
      return new Response(JSON.stringify({ ret: 0, message_id: sentCount * 100 }), { status: 200 });
    },
  });
  assert.equal(res.chunks, 2);
  assert.deepEqual(res.messageIds, ["100", "200"]);
});

test("resolveProfileStatePath isolates profiles cleanly", () => {
  const p1 = resolveProfileStatePath({ profileFlag: "Ops Bot", homeDir: "/tmp/home-a", env: {} });
  const p2 = resolveProfileStatePath({ profileFlag: "Ranger", homeDir: "/tmp/home-a", env: {} });
  assert.equal(p1, path.resolve("/tmp/home-a", ".wechat-bot", "profiles", "ops-bot", "state.json"));
  assert.equal(p2, path.resolve("/tmp/home-a", ".wechat-bot", "profiles", "ranger", "state.json"));
  assert.throws(() => normalizeProfileSlug("!!!"), /Invalid profile name/);
});
