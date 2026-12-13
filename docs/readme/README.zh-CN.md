<h1 align="center">wechat-bot</h1>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat&logo=node.js&logoColor=white" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/deps-zero-08C?style=flat" alt="零 npm 依赖" />
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="License: MIT" />
</p>

<p align="center">
  <sub><a href="../../README.md">English</a></sub>
</p>

<h2 align="center">把微信接到你的 AI Bot。</h2>

<p align="center">
  腾讯官方 iLink Bot API。本机常驻（Orca）或可休眠云端（Grok）。
  扫一次码，之后直接在微信里跟 Bot 对话。
</p>

<p align="center">
  <a href="../../install.md"><ins>安装 →</ins></a>
  &nbsp;·&nbsp;
  <a href="../../install.md#local--orca-always-on-desktop"><ins>本机（Orca）</ins></a>
  &nbsp;·&nbsp;
  <a href="../../install.md#grok--sleepable-cloud-box"><ins>Grok</ins></a>
</p>

---

## 你能得到什么

<table>
<tr>
<td width="50%" valign="top">

### Local 后端

给 **Orca** 用的本机常驻桥（macOS / Windows / Linux）。

- 长轮询守护进程（`serve`）持续 pull/wait
- 系统自启（launchd / 任务计划程序 / systemd）
- MCP 工具 `we_send_reply` 把结果推回微信
- 15 分钟 watchdog：守护进程挂了或登录失效时自动修复 / 弹新码
- 默认拒绝白名单外用户

</td>
<td width="50%" valign="top">

### Grok 后端

给云端 **Grok Bot** 用的可休眠桥。

- `listen` 状态机：chatting → waiting → offline
- 约 20 分钟一次的轻量 Routine 按需唤醒
- `pull` / `reply` 处理收件箱
- 不跑常驻守护进程，省唤醒次数

</td>
</tr>
</table>

### 共用能力

- **扫码登录 + 选项卡** — 图片二维码，以及 `Scanned` / `Refresh QR` / 验证码
- **多 Profile** — `~/.wechat-bot/profiles/<slug>/`，一 Bot 一目录
- **入站围栏** — 微信正文落在 `<<<` / `>>>` 之间，视为不可信数据
- **24 小时回信窗口** — `context_token`；长文自动分段
- **零 npm 依赖** — 只需 Node.js >= 20

---

## 怎么工作

```text
微信  ──iLink──►  wechat-bot  ──►  你的 AI Bot
  ▲                                  │
  └──────── 回信（MCP 或 CLI）────────┘
```

1. **选后端**：Bot 在本机常驻，还是在会休眠的云端。
2. **把 [install.md](../../install.md) 交给 Bot** — 它会自动做完必配步骤，只在扫码 / 验证码选项卡处停下来。
3. **用微信扫码**（过期就点 **Refresh QR**）。之后消息经同一网关往返。

<details>
<summary><b>安全模型（简述）</b></summary>

- **Local `serve`：** 未配置白名单且未 `--allow-all` → 拒绝全部发送者。
- **Grok `listen` / `pull`：** 消息以 JSON 交给 Bot，需在 Bot 侧按绑定白名单过滤。
- 切勿把 `bot_token` 或 `state.json` 贴进对话。

</details>

---

## 安装

打开安装入口，点一张卡片即可（安装步骤为英文，可直接交给 Bot 执行）：

**[→ install.md](../../install.md)**

| 你的环境 | 指南 |
| --- | --- |
| 本机常驻的 Orca | [Local 章节](../../install.md#local--orca-always-on-desktop) |
| 可休眠的 Grok Bot | [Grok 章节](../../install.md#grok--sleepable-cloud-box) |

```bash
git clone https://github.com/jeffwubj/wechat-bot.git
cd wechat-bot
node src/cli.mjs --help
```

MIT © 2026 jeffwubj
