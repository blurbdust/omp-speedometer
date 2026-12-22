/**
 * Turns a tracker view into status-bar text. Pure: colouring goes through a
 * `paint` callback (omp's `ctx.ui.theme.fg` at runtime, identity in tests).
 */
import type { AggregateView } from "./aggregate";
import type { SpeedConfig } from "./config";
import type { DeltaKind, KindRates, KindTotals, Outcome, TokenSource } from "./meter";

export type PaintColor = "success" | "warning" | "error" | "muted" | "dim" | "accent";
export type Paint = (color: PaintColor, text: string) => string;
export const noPaint: Paint = (_c, t) => t;

export interface TierThresholds {
	tierHigh: number;
	tierLow: number;
}

export type StatusView =
	| { phase: "idle" }
	| { phase: "waiting"; waitingMs: number; roundIndex?: number; model?: string; provider?: string }
	| {
			phase: "streaming";
			ttftMs: number | null;
			waitingMs: number;
			liveTps: number | null;
			/** First visible text delta latency, when thinking/tool calls came first. */
			ttftTextMs?: number | null;
			firstKind?: DeltaKind | null;
			kindLive?: KindRates;
			stalledMs?: number | null;
			model?: string;
			provider?: string;
			roundIndex?: number;
	  }
	| {
			phase: "done";
			ttftMs: number | null;
			decodeTps: number | null;
			tokenSource: TokenSource;
			outcome: Outcome;
			/** TTFT is the mean over the agent run's requests (shown with ⌀). */
			ttftAveraged?: boolean;
			/** Decode is token-weighted over the agent run's requests (shown with ⌀). */
			decodeAveraged?: boolean;
			ttftTextMs?: number | null;
			firstKind?: DeltaKind | null;
			streamedByKind?: KindTotals;
			outputTokens?: number;
			genMs?: number | null;
			inputTokens?: number | null;
			cacheReadTokens?: number | null;
			cacheWriteTokens?: number | null;
			model?: string;
			provider?: string;
			roundIndex?: number;
			roundTotal?: number;
	  };

/** `840ms` under 1s, else seconds with one decimal (`1.4s`). */
export function formatMs(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "--";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Whole numbers from 10 up, one decimal below (`4.2`). */
export function formatTps(tps: number): string {
	if (!Number.isFinite(tps) || tps < 0) return "--";
	return tps >= 9.95 ? String(Math.round(tps)) : tps.toFixed(1);
}

/** Compact token counts: 840, 1.2k, 3.4M. */
export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "--";
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Prompt total = uncached input + cache read + cache write. Null when no count is known. */
export function promptTokens(
	input: number | null | undefined,
	cacheRead: number | null | undefined,
	cacheWrite: number | null | undefined,
): number | null {
	let total = 0;
	let known = false;
	for (const n of [input, cacheRead, cacheWrite]) {
		if (typeof n === "number" && Number.isFinite(n) && n >= 0) {
			total += n;
			known = true;
		}
	}
	return known ? total : null;
}

/** Cached share of prompt tokens, or null when unknown/empty. */
export function cacheShare(
	input: number | null | undefined,
	cacheRead: number | null | undefined,
	cacheWrite: number | null | undefined,
): number | null {
	const total = promptTokens(input, cacheRead, cacheWrite);
	if (total === null || total <= 0 || typeof cacheRead !== "number" || !Number.isFinite(cacheRead)) return null;
	return Math.min(1, Math.max(0, cacheRead / total));
}

export function tierColor(tps: number, cfg: Pick<SpeedConfig, "tierHigh" | "tierLow">): PaintColor {
	if (tps > cfg.tierHigh) return "success";
	if (tps < cfg.tierLow) return "error";
	return "warning";
}

const SEP = " · ";
const KIND_LABELS: Record<DeltaKind, string> = { text: "text", thinking: "think", toolcall: "tool" };

/** Status text, or undefined to clear the status entry. */
export function renderStatus(
	view: StatusView,
	cfg: SpeedConfig,
	paint: Paint = noPaint,
	opts?: { thresholds?: TierThresholds; aggregate?: AggregateView; compactBudget?: number },
): string | undefined {
	const p: Paint = cfg.colors ? paint : noPaint;
	const label = (s: string) => p("dim", s);
	const thresholds = opts?.thresholds;
	const tier = (tps: number) => tierColor(tps, thresholds ?? cfg);
	const globalTier = (tps: number) => tierColor(tps, cfg);
	const slow = (ms: number | null | undefined) => cfg.ttftSlowMs > 0 && ms !== null && ms !== undefined && ms > cfg.ttftSlowMs;
	const rate = (tps: number | null, suffix = "", avg = "", useGlobal = false) => {
		if (tps === null) return p("muted", "--");
		return p(useGlobal ? globalTier(tps) : tier(tps), `${avg}${formatTps(tps)}${suffix}`) + " tok/s";
	};
	const ttftValue = (ms: number | null, avg = "") => {
		if (ms === null) return p("muted", "--");
		return slow(ms) ? p("error", `${avg}${formatMs(ms)} !`) : `${avg}${formatMs(ms)}`;
	};

	const parts: string[] = [];
	const done = view.phase === "done" ? view : null;
	const active = view.phase === "streaming";
	const agg = opts?.aggregate;
	const aggParts: string[] = [];
	let aggAvgPart: string | undefined;
	let bareAvgPart: string | undefined;
	if (cfg.showAggregate && agg) {
		if (agg.liveTps !== null && agg.streaming > 0 && (view.phase !== "streaming" || agg.streaming > 1)) {
			const streams = `${agg.streaming} stream${agg.streaming === 1 ? "" : "s"}`;
			aggParts.push(`${label("Σ")} ${label("⇣")} ${rate(agg.liveTps, "", "", true)} · ${label(streams)}`);
		}
		if (agg.requests > 0) {
			aggParts.push(`${label("Σ")} ${formatTokens(agg.totalOutput)} ${label("out")}`);
			if (agg.decodeTps !== null) {
				const est = agg.tokenSource === "estimate" ? "~" : "";
				const avg = `${label("Σ")} ${rate(agg.decodeTps, est, "⌀", true)}`;
				aggParts.push(avg);
				aggAvgPart = avg;
				bareAvgPart = p(globalTier(agg.decodeTps), `⌀${formatTps(agg.decodeTps)}${est} tok/s`);
			}
		}
	}

	if (cfg.showTtft) {
		if (view.phase === "waiting") {
			const ms = view.waitingMs;
			parts.push(`${label("TTFT")} ${p(slow(ms) ? "error" : "muted", `${formatMs(ms)}…${slow(ms) ? " !" : ""}`)}`);
		} else if (view.phase === "streaming" && view.ttftMs === null) {
			const ms = view.waitingMs;
			parts.push(`${label("TTFT")} ${p(slow(ms) ? "error" : "muted", `${formatMs(ms)}…${slow(ms) ? " !" : ""}`)}`);
		} else if (view.phase === "streaming" || view.phase === "done") {
			parts.push(`${label("TTFT")} ${ttftValue(view.ttftMs, done?.ttftAveraged ? "⌀" : "")}`);
		}
	}
	if (view.phase === "waiting" || view.phase === "idle") parts.push(...aggParts);
	if (cfg.showKindBreakdown && (view.phase === "streaming" || view.phase === "done")) {
		if (view.firstKind && view.firstKind !== "text" && view.ttftTextMs !== null && view.ttftTextMs !== undefined) {
			const ms = view.ttftTextMs;
			parts.push(`${label("text")} ${slow(ms) ? p("error", `${formatMs(ms)} !`) : formatMs(ms)}`);
		}
	}
	if (view.phase === "streaming" && cfg.showLiveRate && view.ttftMs !== null) {
		parts.push(`${label("⇣")} ${rate(view.liveTps)}`);
	}
	if (view.phase === "streaming" && cfg.showKindBreakdown && view.kindLive) {
		const bits: string[] = [];
		for (const kind of ["text", "thinking", "toolcall"] as const) {
			const value = view.kindLive[kind];
			if (value !== null && value > 0) bits.push(`${label(KIND_LABELS[kind])} ${p(tier(value), formatTps(value))}`);
		}
		if (bits.length >= 2) parts.push(...bits);
	}
	if (view.phase === "streaming" && view.stalledMs !== null && view.stalledMs !== undefined && view.stalledMs > 0) {
		parts.push(`${label("stalled")} ${p("error", formatMs(view.stalledMs))}`);
	}
	if (view.phase === "streaming") parts.push(...aggParts);
	if (view.phase === "done") {
		if (cfg.showDecode) {
			const est = view.tokenSource === "estimate" ? "~" : "";
			parts.push(`${label("decode")} ${rate(view.decodeTps, view.decodeTps === null ? "" : est, view.decodeAveraged ? "⌀" : "")}`);
		}
		parts.push(...aggParts);
		if (cfg.showVolume) {
			if (view.outputTokens !== undefined) parts.push(`${label("out")} ${formatTokens(view.outputTokens)}`);
			if (view.genMs !== null && view.genMs !== undefined && view.genMs > 0) parts.push(`${label("gen")} ${formatMs(view.genMs)}`);
		}
		if (cfg.showPrompt) {
			const prompt = promptTokens(view.inputTokens, view.cacheReadTokens, view.cacheWriteTokens);
			if (prompt !== null) {
				parts.push(`${label("in")} ${formatTokens(prompt)}`);
				const share = cacheShare(view.inputTokens, view.cacheReadTokens, view.cacheWriteTokens);
				if (share !== null) parts.push(`${label("cache")} ${Math.round(share * 100)}%`);
			}
		}
		if (cfg.showKindBreakdown && view.streamedByKind) {
			const total = view.streamedByKind.text + view.streamedByKind.thinking + view.streamedByKind.toolcall;
			if (total > 0) {
				const bits: string[] = [];
				for (const kind of ["text", "thinking", "toolcall"] as const) {
					const n = view.streamedByKind[kind];
					if (n > 0) bits.push(`${label(KIND_LABELS[kind])} ${Math.round((n / total) * 100)}%`);
				}
				if (bits.length >= 2) parts.push(...bits);
			}
		}
		if (view.outcome !== "ok") parts.push(p("muted", view.outcome));
	}
	if (cfg.showRoundPosition && view.phase !== "idle" && view.roundIndex !== undefined) {
		const total = view.phase === "done" && view.roundTotal !== undefined ? `/${view.roundTotal}` : "";
		parts.push(p("dim", `#${view.roundIndex}${total}`));
	}

	const full = parts.join(SEP);
	if (!full) return undefined;
	const budget = opts?.compactBudget;
	if (budget === undefined || view.phase !== "done") return full;
	const ansi = /\x1b\[[0-9;]*m/g;
	const len = (s: string) => s.replace(ansi, "").length;
	if (len(full) <= budget) return full;

	const ttftPart =
		cfg.showTtft && view.ttftMs !== null
			? `${label("TTFT")} ${ttftValue(view.ttftMs, view.ttftAveraged ? "⌀" : "")}`
			: null;
	const decodePart = cfg.showDecode
		? `${label("decode")} ${rate(view.decodeTps, view.decodeTps === null ? "" : view.tokenSource === "estimate" ? "~" : "", view.decodeAveraged ? "⌀" : "")}`
		: null;
	const tail: string[] = [];
	if (view.outcome !== "ok") tail.push(p("muted", view.outcome));
	if (cfg.showRoundPosition && view.roundIndex !== undefined) {
		const total = view.roundTotal !== undefined ? `/${view.roundTotal}` : "";
		tail.push(p("dim", `#${view.roundIndex}${total}`));
	}
	const cumulative = aggParts;
	const variants: string[][] = [];
	if (ttftPart && decodePart && cumulative.length > 0) variants.push([ttftPart, decodePart, ...cumulative]);
	if (ttftPart && cumulative.length > 0) variants.push([ttftPart, ...cumulative]);
	if (ttftPart && aggAvgPart) variants.push([ttftPart, aggAvgPart]);
	if (aggAvgPart) variants.push([aggAvgPart]);
	if (bareAvgPart) variants.push([bareAvgPart]);
	if (ttftPart && decodePart) variants.push([ttftPart, decodePart]);
	if (ttftPart) variants.push([ttftPart]);
	if (decodePart) variants.push([decodePart]);
	for (const items of variants) {
		const withTail = tail.length > 0 ? [...items, ...tail] : items;
		const candidate = withTail.join(SEP);
		if (len(candidate) <= budget) return candidate;
		const bare = items.join(SEP);
		if (len(bare) <= budget) return bare;
	}
	return bareAvgPart ?? aggAvgPart ?? ttftPart ?? decodePart ?? full;
}
