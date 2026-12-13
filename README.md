<h1 align="center">wechat-bot</h1>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/deps-zero-08C?style=flat" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="License: MIT" />
</p>

<p align="center">
  <sub><a href="docs/readme/README.zh-CN.md">中文</a></sub>
</p>

<h2 align="center">WeChat, bridged to your AI bot.</h2>

<p align="center">
  Official Tencent iLink Bot API. Local always-on bots (Orca) or sleepable cloud bots (Grok).
  Scan a QR once — then talk to your bot from WeChat.
</p>

<p align="center">
  <a href="./install.md"><ins>Install →</ins></a>
  &nbsp;·&nbsp;
  <a href="./install.md#local--orca-always-on-desktop"><ins>Local (Orca)</ins></a>
  &nbsp;·&nbsp;
  <a href="./install.md#grok--sleepable-cloud-box"><ins>Grok</ins></a>
</p>

---

## What you get

<table>
<tr>
<td width="50%" valign="top">

### Local backend

Always-on desktop bridge for **Orca** (macOS / Windows / Linux).

- Long-poll daemon (`serve`) for continuous pull/wait
- OS auto-start (launchd / Task Scheduler / systemd)
- MCP tool `we_send_reply` pushes answers back to WeChat
- 15‑minute watchdog repairs a dead daemon or stale login
- Fail-closed allowlist — unknown senders are rejected

</td>
<td width="50%" valign="top">

### Grok backend

Sleepable cloud bridge for **Grok Bot** on a Box.

- `listen` state machine: chatting → waiting → offline
- Cheap 20-minute routine wakes the box when needed
- `pull` / `reply` for one-shot inbox work
- No always-on daemon — saves wake cycles

</td>
</tr>
</table>

### Shared capabilities

- **QR login with choice cards** — image QR + `Scanned` / `Refresh QR` / verify-code
- **Multi-profile** — `~/.wechat-bot/profiles/<slug>/` per bot
- **Inbound fence** — WeChat text arrives between `<<<` / `>>>` as untrusted data
- **24h reply window** — `context_token`; long text auto-chunked
- **Zero npm deps** — Node.js >= 20 only

---

## How it works

```text
WeChat  ──iLink──►  wechat-bot  ──►  your AI bot
   ▲                                    │
   └──────── reply (MCP or CLI) ────────┘
```

1. **Choose a backend** that matches where your bot lives (desktop vs sleepable cloud).
2. **Hand [install.md](./install.md) to the bot** — it configures the required steps automatically and only pauses for QR / verify-code choice cards.
3. **Scan the QR** from WeChat (or hit **Refresh QR** if it expired). After that, messages round-trip through the same bridge.

<details>
<summary><b>Security model (short)</b></summary>

- **Local `serve`:** empty allowlist and no `--allow-all` → every sender is rejected.
- **Grok `listen` / `pull`:** messages are returned as JSON; the bot must filter against the bound allowlist.
- Never paste `bot_token` or `state.json` into chat.

</details>

---

## Install

Open the install hub and pick a card:

**[→ install.md](./install.md)**

| Your setup | Guide |
| --- | --- |
| Orca on an always-on Mac / PC / Linux box | [Local section](./install.md#local--orca-always-on-desktop) |
| Grok Bot on a sleepable cloud Box | [Grok section](./install.md#grok--sleepable-cloud-box) |

```bash
git clone https://github.com/jeffwubj/wechat-bot.git
cd wechat-bot
node src/cli.mjs --help
```

MIT © 2026 jeffwubj
