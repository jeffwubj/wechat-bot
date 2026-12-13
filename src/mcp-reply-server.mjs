#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP server exposing `we_send_reply`
 * so a local Bot (registered via `orca bot tools add`) can push replies
 * directly back to WeChat using the bound profile's `context_token`.
 */

import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  FIXED_BASE_URL,
  createILinkClient,
  isContextTokenValid,
} from "./ilink-client.mjs";
import {
  appendHistory,
  loadProfileState,
  resolveProfileStatePath,
  saveProfileState,
} from "./store.mjs";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

export const TOOL_DEFINITIONS = [
  {
    name: "we_send_reply",
    description:
      "Send a reply or progress update to the bound WeChat user for this profile (auto-splits long text).",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "Plain text or markdown reply to deliver to WeChat.",
        },
        userId: {
          type: "string",
          description: "Optional target WeChat user ID (defaults to last active sender).",
        },
      },
      required: ["text"],
    },
  },
];

export async function executeSendReplyTool(
  args,
  { stateFile, ilinkClient = createILinkClient(), nowFn = Date.now } = {},
) {
  const text = String(args?.text || "").trim();
  if (!text) {
    return { isError: true, content: [{ type: "text", text: "Error: text is required." }] };
  }

  const state = loadProfileState(stateFile);
  if (!state.token) {
    return {
      isError: true,
      content: [{ type: "text", text: `Error: profile is not logged in (${stateFile}).` }],
    };
  }

  const toUserId = String(args?.userId || state.lastUserId || state.userId || "").trim();
  const session = state.sessions?.[toUserId];
  const nowMs = nowFn();
  if (!toUserId || !isContextTokenValid(session, nowMs)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `Error: missing or expired (>24h) context_token for ${toUserId || "unknown user"}. A new WeChat message is required first.`,
        },
      ],
    };
  }

  const res = await ilinkClient.sendChunkedTextMessage({
    baseUrl: state.baseUrl || FIXED_BASE_URL,
    token: state.token,
    toUserId,
    contextToken: session.contextToken,
    text,
  });

  const nextState = {
    ...state,
    history: appendHistory(state.history, {
      role: "assistant",
      userId: toUserId,
      ts: new Date(nowMs).toISOString(),
      text,
    }),
  };
  saveProfileState(nextState, stateFile);

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          to: toUserId,
          chunks: res.chunks,
          messageIds: res.messageIds,
        }),
      },
    ],
  };
}

export async function handleJsonRpcMessage(msg, deps) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "wechat-bot-mcp-reply", version: "0.1.0" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOL_DEFINITIONS },
    };
  }

  if (method === "tools/call") {
    if (params?.name !== "we_send_reply") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${params?.name}` },
      };
    }
    const result = await executeSendReplyTool(params?.arguments || {}, deps);
    return { jsonrpc: "2.0", id, result };
  }

  if (id === undefined || id === null) return null;
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
}

export function startStdioMcpServer({ stateFile, input = process.stdin, output = process.stdout }) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const deps = { stateFile, ilinkClient: createILinkClient() };

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      output.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }
    try {
      const resp = await handleJsonRpcMessage(msg, deps);
      if (resp) {
        output.write(`${JSON.stringify(resp)}\n`);
      }
    } catch (err) {
      if (msg.id !== undefined && msg.id !== null) {
        output.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          })}\n`,
        );
      }
    }
  });

  return rl;
}

const isMain =
  process.argv[1] && process.argv[1].endsWith("mcp-reply-server.mjs") &&
  import.meta.url === `file://${fileURLToPath(import.meta.url).replace(/^file:\/\//, "")}`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const flags = parseFlags(process.argv.slice(2));
  const stateFile = resolveProfileStatePath({
    stateFlag: flags.state,
    profileFlag: flags.profile,
  });
  startStdioMcpServer({ stateFile });
}
