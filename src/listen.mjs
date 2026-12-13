/**
 * Sleepable-bot listen state machine for cloud backends that bill by wake cycles.
 *
 * Phases:
 *   1. chatting — immediate long-poll for chatSec (default 120s)
 *   2. waiting  — poll once every waitIntervalSec for waitSec (default 600s / 60s)
 *   3. offline  — persist offline and return so a cheap periodic routine can wake later
 */

import {
  DEFAULT_LONG_POLL_TIMEOUT_MS,
  FIXED_BASE_URL,
  isApiErrorResponse,
  isStaleTokenResponse,
} from "./ilink-client.mjs";
import {
  applyUpdatesToState,
  loadProfileState,
  saveProfileState,
  withRouteMode,
} from "./store.mjs";

export async function listenWithStateMachine({
  stateFile,
  ilinkClient,
  chatSec = 120,
  waitSec = 600,
  waitIntervalSec = 60,
  pollTimeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
  pullTimeoutMs = 5000,
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowFn = Date.now,
  onEvent = () => {},
} = {}) {
  if (!stateFile) throw new Error("listenWithStateMachine requires stateFile");
  if (!ilinkClient) throw new Error("listenWithStateMachine requires ilinkClient");

  let state = loadProfileState(stateFile);
  if (!state.token) {
    throw new Error(`No bot token found in ${stateFile}. Run \`login\` first.`);
  }

  const runSinglePoll = async (timeoutMs) => {
    const resp = await ilinkClient.getUpdates({
      baseUrl: state.baseUrl || FIXED_BASE_URL,
      token: state.token,
      getUpdatesBuf: state.getUpdatesBuf || "",
      timeoutMs,
    });
    if (isApiErrorResponse(resp)) {
      const stale = isStaleTokenResponse(resp);
      if (stale) {
        state = { ...state, status: "stale_token" };
        saveProfileState(state, stateFile);
      }
      return {
        apiError: true,
        ret: resp.ret ?? null,
        errcode: resp.errcode ?? null,
        errmsg: resp.errmsg ?? null,
        stale_token: stale,
      };
    }
    const applied = applyUpdatesToState(state, resp, nowFn());
    state = withRouteMode(
      { ...applied.state, status: "connected" },
      applied.messages.length > 0 ? "chatting" : state.route?.mode || "chatting",
      applied.messages.length > 0 ? { lastMessageAtMs: nowFn() } : {},
      nowFn(),
    );
    saveProfileState(state, stateFile);
    return {
      apiError: false,
      messages: applied.messages,
      longpolling_timeout_ms: resp.longpolling_timeout_ms ?? null,
    };
  };

  // Phase 1: chatting
  state = withRouteMode(state, "chatting", {}, nowFn());
  saveProfileState(state, stateFile);
  onEvent({ event: "mode", mode: "chatting" });

  let nextLongPollMs = pollTimeoutMs;
  const chatDeadline = nowFn() + chatSec * 1000;
  while (nowFn() < chatDeadline) {
    const remaining = Math.max(chatDeadline - nowFn(), 1000);
    const stepRes = await runSinglePoll(Math.min(nextLongPollMs, remaining));
    if (stepRes.apiError) {
      onEvent({ event: "api_error", mode: "chatting", ...stepRes });
      if (stepRes.stale_token) return { ok: false, mode: "chatting", ...stepRes };
      await sleepFn(3000);
      continue;
    }
    if (stepRes.longpolling_timeout_ms && stepRes.longpolling_timeout_ms > 0) {
      nextLongPollMs = stepRes.longpolling_timeout_ms;
    }
    if (stepRes.messages.length > 0) {
      return {
        ok: true,
        mode: "chatting",
        count: stepRes.messages.length,
        messages: stepRes.messages,
        recent_history: state.history,
      };
    }
  }

  // Phase 2: waiting
  state = withRouteMode(state, "waiting", {}, nowFn());
  saveProfileState(state, stateFile);
  onEvent({ event: "mode", mode: "waiting" });

  const waitDeadline = nowFn() + waitSec * 1000;
  while (nowFn() < waitDeadline) {
    const sleepMs = Math.min(waitIntervalSec * 1000, Math.max(waitDeadline - nowFn(), 0));
    if (sleepMs > 0) await sleepFn(sleepMs);

    const stepRes = await runSinglePoll(pullTimeoutMs);
    if (stepRes.apiError) {
      onEvent({ event: "api_error", mode: "waiting", ...stepRes });
      if (stepRes.stale_token) return { ok: false, mode: "waiting", ...stepRes };
      continue;
    }
    if (stepRes.messages.length > 0) {
      return {
        ok: true,
        mode: "chatting",
        count: stepRes.messages.length,
        messages: stepRes.messages,
        recent_history: state.history,
      };
    }
  }

  // Phase 3: offline
  state = withRouteMode(state, "offline", {}, nowFn());
  saveProfileState(state, stateFile);
  onEvent({ event: "mode", mode: "offline" });
  return {
    ok: true,
    mode: "offline",
    count: 0,
    messages: [],
    recent_history: state.history,
  };
}
