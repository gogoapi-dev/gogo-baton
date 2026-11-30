<div align="center">
  <img src="./assets/icon.svg" width="84" height="84" alt="gogo-baton" />
  <h1>gogo-baton</h1>
  <p><strong>零依赖 Prompt Cache 防刺客护盾与上下文接力棒引擎（Claude Code CLI + Agent 核心 SDK）</strong></p>
  <p><em>告别离开 6 分钟（API Key 5m）或 65 分钟（1h）回来一句修改触发 240K+ 冷缓存重写；一行 <code>npx gogo-baton doctor</code> 测出你的中转有没有暗吞缓存 —— 0 依赖、0 <code>fetch()</code>、0 遥测、0 本地反代端口。</em></p>

  <p>
    <a href="./README.md">English</a> ·
    <strong>简体中文</strong> ·
    <a href="https://www.npmjs.com/package/gogo-baton">npm</a> ·
    <a href="https://github.com/gogoapi-dev/gogostudio">GogoStudio</a> ·
    <a href="https://gogoapi.dev">GogoAPI</a>
  </p>

  <p>
    <a href="https://www.npmjs.com/package/gogo-baton"><img src="https://img.shields.io/npm/v/gogo-baton?color=BE3B28&label=npm" alt="npm version" /></a>
    <img src="https://img.shields.io/badge/运行时依赖-0-16A34A" alt="0 依赖" />
    <img src="https://img.shields.io/badge/隐私审计-0%20fetch()%20%C2%B7%200%20反代-0F766E" alt="0 fetch 0 反代" />
    <img src="https://img.shields.io/badge/Node-%3E%3D20.0.0-2563EB" alt="Node >= 20" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-7C3AED" alt="MIT License" /></a>
    <a href="https://linux.do"><img src="https://img.shields.io/badge/Community-LINUX%20DO-1E293B" alt="LINUX DO 社区" /></a>
  </p>

  <br />
  <img src="./assets/hero-doctor.png" width="100%" alt="gogo-baton doctor 中转缓存体检与冷缓存报价护盾" />
</div>

---

- **0 运行时依赖**（`dependencies: {}`）
- **0 网络外发 / v0.1 全仓 0 `fetch()`**（由自动化静态红线测试强制守护）
- **0 本地反代端口**（无端口冲突、无中间人风险、绝不破坏热缓存前缀）
- **0 仓库污染**（所有状态与落盘日志隔离在 `~/.gogo-baton/projects/<hash>/`，杜绝工具日志里的密钥被误 `git add`）

---

## 极简架构图

```text
┌────────────────────────────────────────────────────────────────────┐
│  模式 1：Claude Code CLI Hooks（MIT 开源，开箱即用）                 │
│                                                                    │
│  statusline (--chain) ─► CC 原生 prompt_cache 快照（优先级 #1）      │
│  transcript.jsonl     ─► 按 message.id 去重、剔除 sidechain（#2）    │
│  UserPromptSubmit     ─► API Key 冷缓存报价护盾（订阅用户仅提示）     │
│                          └─► 本地编译 5 段式 Checkpoint + 写短票据   │
│  /clear ──► SessionEnd(clear) ──► SessionStart(clear)              │
│                                    └─► 自动注入 Checkpoint + 原提问 │
│                                        （敲 `go` 立即无缝续跑）      │
│  PreCompact / PostCompact ──► 5 段式压缩锚点 + 本地存档              │
└────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────┐
│  模式 2：核心 SDK（`gogo-baton/core`，已原生内置于 GogoStudio v0.8.0） │
│                                                                    │
│  人类视图：uiMessages[]    （无限连续单对话，永不清屏、永不换窗）     │
│  模型帧：  epochContext[]  （热缓存期旧前缀字节不可变                │
│                             + SpillStore 写入时大日志落盘截断        │
│                             + 冷缓存/甜点线自动隐形换棒              │
│                             + tool_use/tool_result 配对强保护        │
│                             + 跨 Epoch 整块剥离 thinking 签名防 400）│
└────────────────────────────────────────────────────────────────────┘
```

---

## 坦诚的能力边界对照：Claude Code Hooks vs 核心 SDK

绝不夸大 CLI Hook 的能力上限，下面是两种模式的真实边界：

| 核心能力 | Claude Code Hooks（`gogo-baton init`） | 核心 SDK（`gogo-baton/core` / GogoStudio） |
| :--- | :--- | :--- |
| **真实 5m / 1h TTL 与中转吞缓存体检（`doctor`）** | 100% 自动（`statusline --chain` + 去重 transcript） | 100% 自动（直读 API `usage`） |
| **冷缓存防刺客** | API Key 触发报价式拦截（`冷重写 ≈ $0.90 → /clear 接棒 ≈ $0.14`）；同句 120s 重发直接放行；订阅用户仅提醒不拦截 | 100% 隐形换棒（发请求前自动切换 Epoch，无需敲 `/clear`） |
| **结构化接棒不失忆** | `/clear` 后由 `SessionStart(clear)` 自动注入 5 段式 Checkpoint + 被拦原提问，敲 `go` 续跑 | 底层切换 `epochContext[]`，前端 `uiMessages[]` 连续无感 |
| **写入时大工具输出落盘截断** | Hooks 侧不重复造轮子（CC 已原生落盘内置大输出） | 100% 内置（`SpillStore` 写入瞬间留前 30 + 后 30 行 + 路径，绝不改旧前缀） |
| **`tool_use/result` 与 `thinking` 签名保护** | 解析 transcript 时严格遵守 | 每次切分强制校验，跨 Epoch 携带回合自动整块剥离 `thinking` / `redacted_thinking` 防 400 |

---

## 快速上手（Claude Code CLI）

环境要求：Node.js `>= 20.0.0`。

```bash
# 1. 在当前项目安装 Hooks（加 --global 安装到 ~/.claude/settings.json）
#    加 --statusline 会用 --chain 无损包装你原有的 statusLine
npx gogo-baton init --statusline

# 2. 一键体检真实 5m/1h TTL、中转是否吞缓存、transcript 去重明细与 CC 原生配置
npx gogo-baton doctor

# 3. 用你自己的真实 Claude Code transcript 算一笔去重实账
npx gogo-baton bench --transcript ~/.claude/projects/<project>/<session>.jsonl

# 4. 无损卸载（自动保留你的其他 Hooks 并还原原 statusLine）
npx gogo-baton uninstall
```

### 冷缓存护盾实际体验

当你用 API Key 离开超过 5 分钟、带着 240K 上下文回来发消息时：

```text
[gogo-baton] Cold cache shield (ticket a1b2c3d4)
Cold re-cache ≈ $0.90 (240K tok) → /clear baton relay ≈ $0.14 (~38K tok), saves ≈ $0.76 (84%)
Checkpoint + your prompt are saved. Run `/clear` then type `go` to continue seamlessly —
OR resend the exact same prompt within 120s to proceed without clearing.
```

- **想省下这笔冷缓存重写费**：输入 `/clear`，新会话自动接棒后敲 `go`，无需重新解释背景或重打原提问。
- **这次不想清**：120 秒内按上箭头 + 回车重发同一句，自动放行。
- **多终端同项目并发**：检测到多张有效票据时绝不盲目错注，安全提示 `gogo-baton resume <ticket-id>`。
- **绝不卡死终端**：所有 Hook 顶层异常兜底 `exit 0`，本地编译硬超时保护。

---

## 快速上手（核心 SDK）

```ts
import { InfiniteThread, MODEL_PRICING_PRESETS } from 'gogo-baton';

const thread = new InfiniteThread({
  cwd: process.cwd(),
  sessionId: 'chat-001',
  keepRecentTurns: 1,
  cacheGuard: {
    defaultTtlTier: '5m',
    coldRelayMinTokens: 80_000,
    baseOverheadTokens: 4_000,
    pricing: MODEL_PRICING_PRESETS['claude-sonnet'],
  },
});

// 大工具日志在写入瞬间落盘至 ~/.gogo-baton，绝不改写热缓存前缀
thread.appendUserMessage('跑一遍全量单测');
thread.appendToolResult({ toolUseId: 'tu_1', toolName: 'Bash', output: giantLog });

// 每次发请求前调用：热缓存期原样返回，冷缓存或超甜点线自动隐形换棒
const req = thread.prepareModelRequest();
// 把 req.messages 发给模型，UI 永远渲染完整的 thread.getUiMessages()
```

---

## 透明基准与真实账单审计

所有算账公式都在不足 200 行的零依赖脚本 [`bench/analyze.ts`](./bench/analyze.ts) 中，欢迎逐行审计。

下表为可一键复现的 **离线 30 轮编码 + 1 次冷缓存归来模拟回放**（`node packages/cli/index.ts bench`，明确标注为 **SIMULATED 模拟回放**；Hooks 模式按诚实的 **38K** 接棒底噪计——含 CC 系统提示词 + 工具定义 + `CLAUDE.md` + 3K Checkpoint）。公开实测协议与脱敏工具见 [`bench/PROTOCOL.md`](./bench/PROTOCOL.md)。

| 场景（按 Claude Sonnet 5.5 公开费率） | TTL | 换棒次数 | Cache Read | Cache Write | 命中率 | 输入总费用 | 对比裸跑 |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| 裸跑 CC（5m TTL，离开 6 分钟） | 5m | 0 | 4.77M | 0.51M | 90.4% | $1.74 | 基准 |
| +gogo-baton Hooks（5m，`/clear` 接棒） | 5m | 1 | 3.15M | 0.33M | 90.6% | $1.13 | **-35.1%** |
| +gogo-baton SDK（5m，落盘截断 + 隐形换棒） | 5m | 1 | 1.14M | 0.14M | 89.1% | $0.47 | **-73.0%** |
| 裸跑 CC（1h TTL，离开 65 分钟） | 1h | 0 | 4.77M | 0.51M | 90.4% | $2.50 | 基准 |
| +gogo-baton Hooks（1h，`/clear` 接棒） | 1h | 1 | 3.15M | 0.33M | 90.6% | $1.62 | **-35.2%** |
| +gogo-baton SDK（1h，落盘截断 + 隐形换棒） | 1h | 1 | 1.14M | 0.14M | 89.1% | $0.68 | **-72.8%** |

*（同场景按 Claude Opus 5.5 费率：裸跑 5m `$3.49` → Hooks `$2.26 (-35.2%)` → SDK `$0.93 (-73.4%)`；裸跑 1h `$5.01` → Hooks `$3.23 (-35.5%)` → SDK `$1.35 (-73.1%)`。）*

---

## 工程红线（自动化单测强制守护）

1. **绝不在缓存仍热时每轮改写旧历史前缀**（避免打碎 Prompt Cache 导致费用暴涨）。
2. **默认 0 后台保活请求、v0.1 全仓 0 `fetch()` 静默网络外发**。
3. **v0.1 绝不起任何本地常驻反代端口**。
4. **0 遥测、0 埋点、0 外部运行时依赖**（`dependencies: {}`）。
5. **所有运行产物隔离在仓库外**（`~/.gogo-baton/`）。

---

## 相关生态

`gogo-baton` 采用 MIT 协议开源，由 [`gogoapi-dev`](https://github.com/gogoapi-dev) 维护：

- **GogoStudio（`v0.8.0+`）** — 原生桌面端 AI 编程工作台，已原生内置 `gogo-baton/core` 引擎（主进程仅净增 `27.7 KB`、0 外部依赖），开箱即享「UI 永不换窗 + 全工具写入落盘截断 + 零 `/clear` 隐形换棒」。
- **GogoAPI** — 稳定透传原生 Prompt Cache 的多模型 API 网关（可直接用 `gogo-baton doctor` 实测验证缓存命中）。

## 社区与致谢

本项目链接并认可 [LINUX DO](https://linux.do) 社区的开源分享与技术交流精神，欢迎各位佬友体验、提 Issue 或提交 PR 共建。

## 开源协议

[MIT](./LICENSE) © 2026 GogoAPI
