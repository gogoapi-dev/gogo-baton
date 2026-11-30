# gogo-baton

[中文文档](./README.zh-CN.md)

**Zero-dependency prompt cache guard & context baton engine — for Claude Code CLI and Agent SDKs.**

Stop paying full cold-cache rewrites when you step away for 6 minutes (API key 5m TTL) or 65 minutes (1h TTL), stop losing hard file/error anchors across `/clear` and `/compact`, and audit whether your API relay is silently stripping prompt cache headers.

- **0 runtime dependencies** (`dependencies: {}`)
- **0 network calls / 0 `fetch()` in v0.1** (verified by automated redline tests)
- **0 local proxy ports** (no MITM, no port conflicts, no broken prefixes)
- **0 repo pollution** (all artifacts isolated under `~/.gogo-baton/projects/<hash>/` so secrets in logs can never be `git add`ed)

---

## Architecture

```text
┌────────────────────────────────────────────────────────────────────┐
│  Mode 1: Claude Code CLI Hooks (open-source, works out of the box) │
│                                                                    │
│  statusline (--chain) ─► prompt_cache snapshot (priority #1)       │
│  transcript.jsonl     ─► dedup by message.id, skip sidechains (#2) │
│  UserPromptSubmit     ─► cold-cache cost quote shield (API key)    │
│                          └─► saves local 5-section checkpoint      │
│                              + short-TTL baton ticket              │
│  /clear ──► SessionEnd(clear) ──► SessionStart(clear)              │
│                                    └─► injects checkpoint + prompt │
│                                        (type `go` to continue)     │
│  PreCompact / PostCompact ──► 5-section anchor + local archive     │
└────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────┐
│  Mode 2: Core SDK (`gogo-baton/core`, built into GogoStudio)       │
│                                                                    │
│  Human UI:   uiMessages[]    (infinite continuous thread, never    │
│                               clears or jumps windows)             │
│  LLM Frame:  epochContext[]  (immutable prefix while cache is warm │
│                               + write-time SpillStore truncation   │
│                               + invisible epoch relay on cold TTL  │
│                               + tool_use/result pairing guard      │
│                               + wholesale thinking strip on relay) │
└────────────────────────────────────────────────────────────────────┘
```

---

## Honest Capability Matrix: Claude Code Hooks vs Core SDK

We don't oversell what CLI hooks can do without a local proxy. Here is the exact boundary:

| Capability | Claude Code Hooks (`gogo-baton init`) | Core SDK (`gogo-baton/core` / GogoStudio) |
| :--- | :--- | :--- |
| **Dynamic 5m / 1h TTL & proxy cache audit (`doctor`)** | 100% automatic (`statusline --chain` + deduped transcript) | 100% automatic (direct API `usage`) |
| **Cold-cache cost protection** | Quote-style shield on API key (`Cold ≈ $0.90 → /clear ≈ $0.14`); 120s same-prompt resend bypass; subscription users warn-only | 100% invisible epoch relay before sending request (no `/clear` needed) |
| **Structured baton handoff** | `/clear` → `SessionStart(clear)` auto-injects 5-section checkpoint + blocked prompt (type `go`) | Seamless `epochContext[]` switch while `uiMessages[]` stays intact |
| **Write-time tool output spill-to-disk** | Skipped in hooks (Claude Code already spills large built-in outputs natively) | 100% built-in (`SpillStore`: head 30 + tail 30 + disk path; warm prefix never mutated) |
| **`tool_use/result` & `thinking` signature safety** | Respected during transcript parsing | Strictly enforced on every split (`thinking` & `redacted_thinking` stripped wholesale across epoch boundaries to avoid HTTP 400) |

---

## Quick Start (Claude Code CLI)

Requires Node.js `>= 20.0.0`.

```bash
# 1. Install hooks for the current project (or pass --global for ~/.claude/settings.json)
#    Add --statusline to safely wrap your existing statusLine with `--chain`
npx gogo-baton init --statusline

# 2. Audit real 5m/1h TTL, proxy cache passthrough, and native CC config
npx gogo-baton doctor

# 3. Audit your own real Claude Code transcript for cold-cache savings
npx gogo-baton bench --transcript ~/.claude/projects/<project>/<session>.jsonl

# 4. Uninstall cleanly (restores your original hooks & statusLine)
npx gogo-baton uninstall
```

### How the Cold-Cache Shield Feels

When you return after a break (e.g. >5 minutes on an API key with 240K context):

```text
[gogo-baton] Cold cache shield (ticket a1b2c3d4)
Cold re-cache ≈ $0.90 (240K tok) → /clear baton relay ≈ $0.14 (~38K tok), saves ≈ $0.76 (84%)
Checkpoint + your prompt are saved. Run `/clear` then type `go` to continue seamlessly —
OR resend the exact same prompt within 120s to proceed without clearing.
```

- Want to save the `$0.76`? Run `/clear`, then type `go`. `gogo-baton` automatically injects the deterministic 5-section checkpoint + your intercepted prompt.
- Don't want to clear? Just press Up-Arrow + Enter within 120 seconds — it bypasses automatically.
- Multiple terminals active in the same project? `gogo-baton` never blindly injects the wrong ticket; it prompts `gogo-baton resume <ticket-id>`.
- Any hook error or timeout always fails open (`exit 0`) so it never locks your terminal.

---

## Quick Start (Core SDK)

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

// Oversized tool output spills to ~/.gogo-baton at write time; old prefix is never mutated.
thread.appendUserMessage('Run the full test suite');
thread.appendToolResult({ toolUseId: 'tu_1', toolName: 'Bash', output: giantLog });

// Before each LLM API call: keeps warm prefix untouched, or invisibly relays on cold cache.
const req = thread.prepareModelRequest();
// Send `req.messages` to the LLM; keep rendering `thread.getUiMessages()` in your UI!
```

---

## Transparent Benchmark & Real Billing Audit

Every cost formula lives in [`bench/analyze.ts`](./bench/analyze.ts) (**<200 LOC, zero dependencies**).

Below is the reproducible **offline 30-turn + 1 cold-cache break simulation** (`node packages/cli/index.ts bench`, clearly labeled **SIMULATED**; hooks mode uses an honest **38K** post-relay floor for CC system prompt + tools + `CLAUDE.md` + 3K checkpoint). For live direct-API benchmark rules and transcript sanitization, see [`bench/PROTOCOL.md`](./bench/PROTOCOL.md).

| Scenario (Claude Sonnet 5.5 pricing) | TTL | Relays | Cache Read | Cache Write | Hit Ratio | Input Cost | vs Bare |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| Bare CC (5m TTL, 6m idle) | 5m | 0 | 4.77M | 0.51M | 90.4% | $1.74 | baseline |
| +gogo-baton Hooks (5m, `/clear` relay) | 5m | 1 | 3.15M | 0.33M | 90.6% | $1.13 | **-35.1%** |
| +gogo-baton SDK (5m, Spill + Relay) | 5m | 1 | 1.14M | 0.14M | 89.1% | $0.47 | **-73.0%** |
| Bare CC (1h TTL, 65m idle) | 1h | 0 | 4.77M | 0.51M | 90.4% | $2.50 | baseline |
| +gogo-baton Hooks (1h, `/clear` relay) | 1h | 1 | 3.15M | 0.33M | 90.6% | $1.62 | **-35.2%** |
| +gogo-baton SDK (1h, Spill + Relay) | 1h | 1 | 1.14M | 0.14M | 89.1% | $0.68 | **-72.8%** |

*(On Claude Opus 5.5 pricing under the same 30-turn replay: Bare 5m `$3.49` → Hooks `$2.26 (-35.2%)` → SDK `$0.93 (-73.4%)`; Bare 1h `$5.01` → Hooks `$3.23 (-35.5%)` → SDK `$1.35 (-73.1%)`.)*

---

## Engineering Redlines (Enforced by Automated Tests)

1. **Never mutate old prefixes while prompt cache is warm** (prevents 5x–10x cache-busting bills).
2. **Zero background keep-alive requests & zero silent network egress** (`v0.1` contains literally zero `fetch()` calls).
3. **Zero local reverse-proxy ports in v0.1**.
4. **Zero telemetry, zero external runtime dependencies** (`dependencies: {}`).
5. **All runtime artifacts live outside your git repository** (`~/.gogo-baton/`).

---

## Ecosystem

`gogo-baton` is MIT-licensed and maintained by [`gogoapi-dev`](https://github.com/gogoapi-dev):

- **GogoStudio** — Native desktop AI coding workspace that embeds `gogo-baton/core` natively for full Infinite Thread + write-time spill + invisible epoch relay without ever typing `/clear`.
- **GogoAPI** — Stable multi-model API gateway with prompt-cache header passthrough (verifiable directly with `gogo-baton doctor`).

## License

[MIT](./LICENSE) © 2026 GogoAPI
