# omp-speedometer

Live LLM speed metrics for [omp (Oh My Pi)](https://github.com/can1357/oh-my-pi) in the status bar.

```
waiting:     TTFT 1.2s…
streaming:   TTFT 840ms · ⇣ 62 tok/s · text 44 · think 18
finished:    TTFT 840ms · text 1.2s · decode 58 tok/s · out 840 · gen 2.1s · in 24k · cache 80%
estimated:   TTFT 840ms · decode 58~ tok/s
too short:   TTFT 840ms · decode --
aborted:     TTFT 840ms · decode 41~ tok/s · aborted
round over:  TTFT ⌀1.1s · decode ⌀58 tok/s · Σ 14.2k out · Σ ⌀74 tok/s · out 2.4k · gen 42s · #3/3
aggregate:   Σ ⇣ 132 tok/s · 2 streams · Σ 14.2k out · Σ ⌀74 tok/s
```

Before the first request, nothing is shown. Each model request in a tool loop is measured separately. After a request finishes, its result stays visible until the next request starts.

**Round summary (`⌀`).** A round is one prompt plus its tool loop: omp's agent run, from `agent_start` to `agent_end`. When a round with more than one request ends, the display switches to round averages:

- TTFT is the mean over the round's requests.
- Decode is token-weighted: the round's total output tokens divided by its total generation time.

The last request of a round is often a tiny final answer, which on its own shows `--`; this replaces that. Mid-round, if the latest request is too short to measure, decode shows the round's average so far. Turn this off with `roundSummary false`.

Round views also show total output/generation, prompt/cache totals, kind shares, and position `#n/m`. Completed rounds are kept for `/tps rounds` (`RoundHistory`). `showVolume`, `showPrompt`, `showKindBreakdown`, and `showRoundPosition` toggle the status fragments.

**Cross-agent aggregate (`Σ`).** Main and subagent bindings share a process-wide hub. When more than one stream is active, or when the main agent is idle while a subagent streams, the status bar adds the summed live rate and active stream count. Completed main and subagent requests also contribute cumulative output and token-weighted decode (`Σ ... out · Σ ⌀... tok/s`). `/tps agents` lists those records by role and binding. The advisor is still excluded; cache warming never changes the display. The hub is process-local, so a subagent running in another process would not contribute. Turn the fragments off with `showAggregate false`.

The cumulative aggregate fragments render right after the per-request decode (or TTFT while waiting), before the longer detail fragments, so they survive truncation and remain visible after a turn ends.

## What the numbers mean

All timestamps come from `performance.now()` (monotonic).

| Time | When it is recorded |
| --- | --- |
| `t_req` | omp is about to send the request (the `before_provider_request` event) |
| `t_first` | the first streamed delta of any kind arrives: text, thinking, or tool-call arguments |
| `t_end` | the assistant message ends (`message_end`) |

**TTFT** = `t_first − t_req`. It is shown in ms under 1 s (`840ms`), otherwise in seconds with one decimal (`1.4s`). While you wait, it counts up (`1.2s…`). For a local or self-hosted model this is mostly prompt-processing time.

- With `showKindBreakdown`, when thinking or a tool call arrives before visible text, the status adds the first-text latency (`text 1.2s`).
- TTFT gets a `!` marker when it exceeds `ttftSlowMs` (default 5 s; `0` disables).

**⇣ live tok/s** is the streaming rate, updated while tokens arrive:

- Providers don't report token counts mid-stream, so each delta starts at chars/4. Thinking and tool-call deltas count too. With `calibrate`, a per provider+model factor is learned from finished provider usage (clamped 0.25–4, slow EWMA) and applied to later streams.
- The rate uses a sliding window measured in wall time, 2 s by default: `tokens in (windowStart, now] / (now − windowStart)`, where `windowStart = max(now − window, t_first)`. Gaps between chunks are never used as the denominator. A provider that stalls and then flushes 500 tokens therefore shows `500 / 2 s = 250 tok/s` for a moment, not 5000.
- The first chunk's tokens are excluded because they were generated during TTFT.
- Nothing is shown (`--`) until 750 ms after the first token.
- The rate decays toward 0 if the stream stalls. When no delta arrives for `stallMs` (default 3 s; `0` disables), streaming views add `stalled 3.1s`.
- With `showKindBreakdown`, per-kind live rates appear when more than one stream kind has measurable tokens.

**decode tok/s** is the final generation speed: `output tokens / (t_end − t_first)`. It excludes TTFT.

- It uses the provider-reported `usage.output` when available. In omp, that count already includes reasoning tokens.
- If the provider reported reasoning tokens but none were streamed (hidden or encrypted thinking), those tokens were generated before `t_first`. They are subtracted so they don't inflate decode.
- Without usage, the output is estimated and marked with a trailing `~`. The estimate uses omp's own native tokenizer on the finished message when it can be loaded, otherwise chars/4.
- It shows `--` when generation took under 250 ms or produced under 10 tokens, since such samples are too noisy.
- Cached or non-streamed responses that arrive all at once show TTFT and `--` for both rates.
- With `showVolume`, done views append output tokens and generation time (`out 840 · gen 2.1s`); round summaries use round totals.
- With `showPrompt`, done views append prompt tokens and cached share (`in 24k · cache 80%`). Prompt total is uncached input + cache read + cache write from provider usage.
- With `showKindBreakdown`, done views show streamed token shares when more than one kind produced tokens; `/tps kinds` gives the aggregate shares.

## Install (local link)

```sh
omp plugin link /path/to/omp-speedometer      # symlinks into ~/.omp/plugins/node_modules
omp plugin doctor                             # health check; omp-speedometer should be listed with no errors
omp plugin list                               # should show omp-speedometer, enabled
```

`omp plugin install /path/to/omp-speedometer` does the same thing, because local paths are routed to `link`. To try it once without installing:

```sh
omp -e /path/to/omp-speedometer/src/index.ts
```

To uninstall: `omp plugin uninstall omp-speedometer`.

## Where it shows up

By default (`placement inline`), the meter sits inside the status bar, right after the `$` cost and just left of the context gauge. In inline mode, when the full done text would not fit the terminal (below 220 columns), the extension selects a compact done variant from TTFT, decode, cumulative `Σ` output/average, outcome, and round position; the compact variants are ordered so `Σ ⌀… tok/s` survives even narrow budgets.

omp has no API for extensions to add native status-line segments. The meter's text goes through `ctx.ui.setStatus`, and omp's built-in `status` segment renders that text inline. To get there, at startup in the TUI the extension applies **runtime-only** setting overrides:

- `statusLine.preset` becomes `custom`, using your current preset's segments, separator and segment options, with `status` inserted after `cost`.
- `statusLine.showHookStatus` becomes `false`, so the text isn't drawn twice.

These overrides are never written to your config, and they vanish when omp exits. Things to know:

- **Other extensions:** their `setStatus` texts move into the same inline segment.
- **Your own status-line settings:** in-memory overrides outrank them. While the meter is inline, edits to `statusLine.*` in `/settings` won't show. Switch to `row` to edit them.
- **Colors:** inline, omp paints all hook text in the theme accent, so the tier colors are lost.
- **Already placed:** if your custom layout already contains the `status` segment, nothing is changed.

`placement row` leaves omp's status line alone. The meter then gets its own row under the bar. Its row text is right-truncated at terminal width; placing the aggregate fragments early keeps `Σ ... out · Σ ⌀... tok/s` visible. Inline compacting does not apply in row mode.

With `adaptiveTiers`, once history has five measurable decode samples for the current model+provider, tiers are relative to that baseline (success above 1.25×, error below 0.75×); thinner history uses the global `tierHigh`/`tierLow`.

## Config

Settings use omp's plugin settings store. They are typed by the `omp.settings` schema in `package.json`.

```sh
omp plugin config list omp-speedometer
omp plugin config set  omp-speedometer windowMs 3000
omp plugin config set  omp-speedometer colors false
omp plugin config set  omp-speedometer showLiveRate false
omp plugin config delete omp-speedometer windowMs
```

Settings load when a session starts. Run `/tps reload` to apply changes to a running session. Project-local overrides (`--local`) are honoured.

| key | default | meaning |
| --- | --- | --- |
| `windowMs` | 2000 | Sliding window for the live rate (ms) |
| `minWindowMs` | 750 | Time after the first token before a live rate is shown (ms) |
| `minDecodeMs` | 250 | Decode shows `--` below this generation time (ms) |
| `minDecodeTokens` | 10 | Decode shows `--` below this many output tokens |
| `colors` | true | Colour tok/s by tier using theme colours (success / warning / error) |
| `tierHigh` | 50 | tok/s above this is green |
| `tierLow` | 10 | tok/s below this is red; values in between are yellow |
| `showTtft` | true | Show TTFT |
| `showLiveRate` | true | Show live ⇣ tok/s |
| `showDecode` | true | Show final decode tok/s |
| `refreshMs` | 100 | Redraw interval while a request is in flight (100 = max 10/s) |
| `historySize` | 50 | Responses kept for `/tps` |
| `roundSummary` | true | When a multi-request round ends, show its averages (⌀) |
| `placement` | inline | `inline`: in the status bar after `$`; `row`: own row under the bar |
| `estimator` | auto | `auto`: native tokenizer for the final fallback estimate when loadable; `chars`: chars/4 everywhere |
| `showKindBreakdown` | true | Show first-text TTFT split, per-kind live rates, and done kind shares |
| `showVolume` | true | Show output tokens and generation time in done views |
| `showPrompt` | true | Show prompt token total and cached share in done views |
| `showAggregate` | true | Show main + subagent aggregate in the status bar |
| `showRoundPosition` | true | Show `#n`/`#n/m` request position |
| `stallMs` | 3000 | No-delta duration before `stalled` appears; 0 disables |
| `ttftSlowMs` | 5000 | TTFT above this gets `!`; 0 disables |
| `calibrate` | true | Calibrate live chars/4 estimates against provider output |
| `adaptiveTiers` | true | Derive per-model/provider tiers after five samples |
| `persistHistory` | true | Append finished responses to `speedometer-history.jsonl` |
| `persistHistorySize` | 1000 | Responses kept for `/tps all` (file compacted on load) |

Persistent history is JSONL under `$PI_CONFIG_DIR` (default `~/.omp`): `speedometer-history.jsonl`. It stores model, provider, timings, token counts, and outcome—no prompts. Concurrent sessions append; the file is compacted to the newest `persistHistorySize` valid records when loaded.

## `/tps`

```
/tps [N]             last N current-session responses
/tps all [N]         last N persisted responses
/tps models [N]      group current history by model+provider
/tps rounds [N]      completed round summaries
/tps kinds [N]       streamed token shares by kind
/tps agents [N]      main + subagent records
/tps json [N]        versioned JSON report with p50/p90/p95 summary
/tps csv [N]         CSV rows
/tps export [N] [f]  write JSON report to f (default omp-speedometer-report.json in cwd)
/tps config          effective settings, estimator, placement, history file
/tps reload          re-read settings and persisted history
/tps clear           clear current history, rounds, and aggregate stats
/tps clear all       also truncate the persisted JSONL file
```

The default table lists time, model, provider, TTFT, decode, output tokens, count source, generation time, input tokens, cache share, and status, followed by medians. Reports are drawn in the transcript but never sent to the model. If you run a report while a response is streaming, omp shows it once that run ends.

## Scope and edge cases

- **Subagents** (task tool, eval `agent()`, `/tan`) run in their own extension bindings and contribute to the shared aggregate and `/tps agents`; their per-request records stay separate from the main history. The advisor is still ignored. Parallel subagent streams never mix into the main round numbers, only into `Σ` aggregate.
- **Concurrent side requests** (`/btw`, the advisor, prompt-cache warming) also fire `before_provider_request`:
  - Requests made while the session is idle (cache warming) never change the display.
  - When a response starts, its `t_req` is taken from the newest pending request for the same model.
- **Retries:** an in-stream provider retry restarts the measurement.
- **Aborts and errors** show whatever was measured and are flagged `aborted` or `error`. A request that never produced a message is closed at `agent_end`.
- **Robustness:** handlers never throw into omp. Every handler is wrapped in try/catch, timers use omp's isolated `ctx.setTimeout` / `ctx.setInterval`, and `before_provider_request` always returns `undefined` so the request payload is never replaced.

## Troubleshooting

`OMP_SPEEDOMETER_DEBUG=/tmp/speed.jsonl omp …` appends one JSON line per lifecycle event and per finished response. The lines include omp's own provider-measured `ttft` for cross-checking. This works in `-p` print mode too, where there is no status bar.

## Development

```sh
bun test                    # or, with no bun on PATH: BUN_BE_BUN=1 omp test
```

Layout:

| file | role |
| --- | --- |
| `src/meter.ts` | Rolling window, per-kind rates, decode math, per-request meter (pure) |
| `src/tracker.ts` | Event → phase state machine, pending matching, rounds, calibration wiring (pure, injected clocks) |
| `src/aggregate.ts` | Process-wide main + subagent hub (pure except `globalThis` singleton) |
| `src/estimate.ts` | Token estimators and provider/model calibrator |
| `src/format.ts` | Status text, tiering, compact counts, prompt/cache helpers |
| `src/history.ts` | Ring buffers, `/tps` reports, JSON/CSV summaries, JSONL parse/serialize |
| `src/config.ts` | Settings normalisation |
| `src/index.ts` | The only omp-facing file: events, hub wiring, timers, persistence, `/tps` |
