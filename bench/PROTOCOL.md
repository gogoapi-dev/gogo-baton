# gogo-baton Reproducible Benchmark Protocol

To keep published numbers 100% verifiable and free of cherry-picking, **every public benchmark claim** follows this protocol:

## 1. Two-Layer Transparency

1. **Offline Replay (`bench/analyze.ts`, <200 LOC)**:
   - Runs locally with zero API calls (`gogo-baton bench`).
   - Always labeled **SIMULATED** — exists purely to audit pricing math and compare bare vs Hooks vs SDK mechanics.
2. **Live Direct-API Benchmark (`bench/traces/`)**:
   - Required before publishing public cost-saving claims.
   - Uses **direct Anthropic API** (never third-party relays/account pools, which introduce noisy account-rotation misses).
   - Separates **API Key (5m TTL)** and **Subscription (1h TTL)** completely — never mixes dollars with plan quota.

## 2. Three Comparison Groups

| Group | Configuration |
| :--- | :--- |
| **A. Bare CC (5m API Key)** | Default Claude Code with `ANTHROPIC_API_KEY`, no `gogo-baton`, no custom compaction tweaks |
| **B. CC Native Optimal** | Default Claude Code with best native settings (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS` / manual `/compact` hygiene) |
| **C. CC + `gogo-baton`** | Claude Code with `gogo-baton init --statusline --mode block`; accept `/clear` → `go` when cold-cache shield triggers |

## 3. Execution Rules

1. Pin a public open-source repo at an exact `git commit` SHA.
2. Execute the fixed 30 prompts in `bench/prompts-30.json`.
3. After Turn 20, perform a **real wall-clock wait** exceeding TTL (`6 minutes` for 5m API-key TTL; `65 minutes` for 1h TTL) — never mock timestamps in live traces.
4. Repeat each group **≥ 3 runs**; report **median + min/max range** AND **task acceptance pass rate** (proving quality did not regress after baton relay!).
5. Sanitize every raw transcript with `node bench/sanitize.ts <raw.jsonl> bench/traces/<run>.sanitized.jsonl` (retaining `message.id`, `requestId`, `model`, `usage`, `timestamp`, `isSidechain`, stripping all code/prompts).
6. Compute costs strictly with `node bench/analyze.ts --transcript bench/traces/<run>.sanitized.jsonl` (deduplicated by `message.id`, sidechains excluded) and record exact Claude Code CLI version.
