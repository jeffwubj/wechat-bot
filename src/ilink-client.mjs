/**
 * Zero-dependency WeChat iLink Bot API client (protocol baseline:
 * `@tencent-weixin/openclaw-weixin@2.4.10`).
 */

import crypto from "node:crypto";

export const FIXED_BASE_URL = "https://ilinkai.weixin.qq.com";
export const DEFAULT_BOT_TYPE = "3";
export const ILINK_APP_ID = "bot";
export const CHANNEL_VERSION = "2.4.10";
// Encoded as 0x00MMNNPP for 2.4.10 -> (2 << 16) | (4 << 8) | 10 = 132106.
export const ILINK_APP_CLIENT_VERSION = String((2 << 16) | (4 << 8) | 10);
export const BOT_AGENT = "WeChat-Bot/0.1";

export const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000;
export const DEFAULT_API_TIMEOUT_MS = 15_000;
export const STALE_TOKEN_ERRCODE = -14;
export const CONTEXT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_REPLY_CHUNK_CHARS = 1800;

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

/**
 * Build chat-friendly QR presentment fields.
 *
 * iLink's `qrcode_img_content` is a **URL**, not an image. Chat UIs often
 * render bare URLs as plain text, so bots must embed a QR *image* via markdown.
 */
export function buildQrPresentment(qrcodeImgContent, {
  size = 280,
  alt = "WeChat login QR",
} = {}) {
  const qrcodeUrl = String(qrcodeImgContent || "").trim();
  if (!qrcodeUrl) {
    return {
      qrcode_url: "",
      qr_image_url: "",
      qr_markdown: "",
      user_hint:
        "WeChat 8.0.70+ · enable ClawBot / WeChat plugin · scan the QR image",
    };
  }
  const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&data=${encodeURIComponent(qrcodeUrl)}`;
  return {
    qrcode_url: qrcodeUrl,
    qr_image_url: qrImageUrl,
    qr_markdown: `![${alt}](${qrImageUrl})`,
    user_hint:
      "WeChat 8.0.70+ · enable ClawBot / WeChat plugin · scan the QR image (not the raw link)",
  };
}

/**
 * Choice card for WeChat QR login. Keep labels short — chat UIs render them as buttons.
 *
 * @param {"ready"|"expired"|"timeout"|"need_verifycode"|"verify_code_blocked"|"superseded"} reason
 */
export function buildLoginChoiceCard(reason = "ready") {
  const refresh = {
    id: "refresh_qr",
    label: "Refresh QR",
    description: "Fetch a new WeChat login QR and replace the image above",
    next: "login-start",
  };
  const scanned = {
    id: "scanned",
    label: "Scanned",
    description: "I confirmed on the phone — poll login-wait now",
    next: "login-wait --timeout-sec 180",
  };
  const verify = {
    id: "verify_code",
    label: "I have a verify code",
    description: "Phone shows digits — paste them next",
    next: "login-wait --verify-code <digits> --timeout-sec 180",
  };

  switch (String(reason || "ready")) {
    case "expired":
    case "timeout":
    case "superseded":
    case "verify_code_blocked":
      return {
        reason,
        prompt: "This WeChat login QR is no longer valid. Refresh to get a new one.",
        options: [refresh, verify],
        primary: "refresh_qr",
        rules: [
          "Present Refresh QR as a clickable choice — do not ask the user to type.",
          "On Refresh QR: run login-start, replace the old QR image with the new qr_markdown, and show the ready choice card again.",
        ],
      };
    case "need_verifycode":
      return {
        reason,
        prompt: "WeChat wants the digits shown on the phone.",
        options: [verify, refresh, scanned],
        primary: "verify_code",
        rules: [
          "Ask for the on-phone digits, then run login-wait --verify-code <digits>.",
          "If the code window expired, offer Refresh QR.",
        ],
      };
    case "ready":
    default:
      return {
        reason: "ready",
        prompt: "WeChat login QR is ready. After you scan (or if the phone asks for a code), pick one:",
        options: [scanned, refresh, verify],
        primary: "scanned",
        rules: [
          "Present these as clickable choices / a choice card — do not ask the user to type 'scanned'.",
          "Do not run login-wait until the user picks Scanned or provides verify-code digits.",
          "Refresh QR must always be available so an expired code can be replaced with one click.",
          "When login-wait returns ok:true, continue bind + autostart without asking them to type again.",
        ],
      };
  }
}

export function buildBaseInfo() {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: BOT_AGENT,
  };
}

export function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

export function buildCommonHeaders() {
  return {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
  };
}

export function buildPostHeaders(token) {
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": randomWechatUin(),
    ...buildCommonHeaders(),
  };
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

/**
 * Quote uint64 ID fields before JSON.parse so large IDs stay exact strings.
 */
export function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }

    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index++];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        break;
      }
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor++];
    }
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

export function isApiErrorResponse(resp) {
  return (
    (resp?.ret !== undefined && resp.ret !== 0) ||
    (resp?.errcode !== undefined && resp.errcode !== 0)
  );
}

export function isStaleTokenResponse(resp) {
  return resp?.errcode === STALE_TOKEN_ERRCODE || resp?.ret === STALE_TOKEN_ERRCODE;
}

export function isContextTokenValid(session, nowMs = Date.now(), ttlMs = CONTEXT_TOKEN_TTL_MS) {
  if (!session?.contextToken) return false;
  if (!Number.isFinite(session.updatedAtMs) || session.updatedAtMs <= 0) return false;
  return nowMs - session.updatedAtMs <= ttlMs;
}

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

async function fetchJsonText({
  method,
  baseUrl,
  endpoint,
  body,
  token,
  timeoutMs,
  fetchImpl = fetch,
}) {
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl)).toString();
  const headers = method === "GET" ? buildCommonHeaders() : buildPostHeaders(token);
  const controller = timeoutMs ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    const res = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${endpoint}: ${rawText}`);
    }
    return rawText;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchQrCode({
  baseUrl = FIXED_BASE_URL,
  botType = DEFAULT_BOT_TYPE,
  localTokenList = [],
  fetchImpl = fetch,
} = {}) {
  const rawText = await fetchJsonText({
    method: "POST",
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: JSON.stringify({ local_token_list: localTokenList }),
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchImpl,
  });
  return JSON.parse(rawText);
}

export async function pollQrStatus({
  baseUrl = FIXED_BASE_URL,
  qrcode,
  verifyCode,
  timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verifyCode) {
    endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
  }
  try {
    const rawText = await fetchJsonText({
      method: "GET",
      baseUrl,
      endpoint,
      timeoutMs,
      fetchImpl,
    });
    return JSON.parse(rawText);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { status: "wait" };
    }
    throw err;
  }
}

export async function getUpdates({
  baseUrl = FIXED_BASE_URL,
  token,
  getUpdatesBuf = "",
  timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  if (!token) throw new Error("Missing bot token. Run `login` first.");
  try {
    const rawText = await fetchJsonText({
      method: "POST",
      baseUrl,
      endpoint: "ilink/bot/getupdates",
      body: JSON.stringify({
        get_updates_buf: getUpdatesBuf,
        base_info: buildBaseInfo(),
      }),
      token,
      timeoutMs,
      fetchImpl,
    });
    return parseWeixinApiJson(rawText);
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf, timed_out: true };
    }
    throw err;
  }
}

export async function sendTextMessage({
  baseUrl = FIXED_BASE_URL,
  token,
  toUserId,
  contextToken,
  text,
  clientId = crypto.randomUUID(),
  timeoutMs = DEFAULT_API_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  if (!token) throw new Error("Missing bot token. Run `login` first.");
  if (!toUserId) throw new Error("Missing recipient user ID.");
  if (!contextToken) throw new Error("Missing context_token for recipient.");

  const payload = {
    base_info: buildBaseInfo(),
    msg: {
      from_user_id: "",
      to_user_id: toUserId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      context_token: contextToken,
      item_list: [
        {
          type: 1,
          text_item: { text },
        },
      ],
    },
  };

  const rawText = await fetchJsonText({
    method: "POST",
    baseUrl,
    endpoint: "ilink/bot/sendmessage",
    body: JSON.stringify(payload),
    token,
    timeoutMs,
    fetchImpl,
  });
  const resp = parseWeixinApiJson(rawText);
  if (isApiErrorResponse(resp)) {
    const err = new Error(
      `sendMessage failed: ret=${resp.ret ?? ""} errcode=${resp.errcode ?? ""} errmsg=${resp.errmsg ?? ""}`,
    );
    err.ret = resp.ret ?? null;
    err.errcode = resp.errcode ?? null;
    err.staleToken = isStaleTokenResponse(resp);
    throw err;
  }
  return resp;
}

export async function sendChunkedTextMessage({
  baseUrl = FIXED_BASE_URL,
  token,
  toUserId,
  contextToken,
  text,
  maxChars = DEFAULT_REPLY_CHUNK_CHARS,
  timeoutMs = DEFAULT_API_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const chunks = splitTextChunks(String(text || ""), maxChars);
  const responses = [];
  for (const chunk of chunks) {
    const resp = await sendTextMessage({
      baseUrl,
      token,
      toUserId,
      contextToken,
      text: chunk,
      timeoutMs,
      fetchImpl,
    });
    responses.push(resp);
  }
  return {
    chunks: chunks.length,
    messageIds: responses.map((r) => r.message_id).filter(Boolean),
    responses,
  };
}

export function extractInboundText(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  const parts = [];
  for (const item of items) {
    if (item?.type === 1 && item.text_item?.text) {
      parts.push(item.text_item.text);
    } else if (item?.type === 3 && item.voice_item?.text) {
      parts.push(`[voice] ${item.voice_item.text}`);
    } else if (item?.type === 2) {
      parts.push("[image]");
    } else if (item?.type === 4) {
      parts.push(`[file: ${item.file_item?.file_name ?? "unknown"}]`);
    } else if (item?.type === 5) {
      parts.push("[video]");
    }
  }
  return parts.join("\n").trim();
}

export function splitTextChunks(text, maxChars = DEFAULT_REPLY_CHUNK_CHARS) {
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = remaining.lastIndexOf("\n", maxChars);
    }
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = maxChars;
    }
    const piece = remaining.slice(0, splitAt).trim();
    if (piece) chunks.push(piece);
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

export function createILinkClient({ fetchImpl = fetch, baseUrl = FIXED_BASE_URL } = {}) {
  return {
    fetchQrCode: (opts = {}) => fetchQrCode({ baseUrl, fetchImpl, ...opts }),
    pollQrStatus: (opts) => pollQrStatus({ baseUrl, fetchImpl, ...opts }),
    getUpdates: (opts) => getUpdates({ baseUrl, fetchImpl, ...opts }),
    sendTextMessage: (opts) => sendTextMessage({ baseUrl, fetchImpl, ...opts }),
    sendChunkedTextMessage: (opts) => sendChunkedTextMessage({ baseUrl, fetchImpl, ...opts }),
  };
}
