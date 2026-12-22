/**
 * Settings. omp stores plugin settings in its plugin lockfile, set with
 * `omp plugin config set omp-speedometer <key> <value>` and typed by the
 * `omp.settings` schema in package.json. This module only normalizes raw values;
 * `loadConfig` in index.ts fetches them.
 */

export const PACKAGE_NAME = "omp-speedometer";

export interface SpeedConfig {
	/** Sliding window for the live rate, ms. */
	windowMs: number;
	/** Minimum time since first token before a live rate is shown, ms. */
	minWindowMs: number;
	/** Decode tok/s is `--` below this generation time, ms. */
	minDecodeMs: number;
	/** Decode tok/s is `--` below this many output tokens. */
	minDecodeTokens: number;
	/** Colour tok/s by tier using theme colours. */
	colors: boolean;
	/** tok/s above this is "good" (success colour). */
	tierHigh: number;
	/** tok/s below this is "slow" (error colour); between is warning. */
	tierLow: number;
	showTtft: boolean;
	showLiveRate: boolean;
	showDecode: boolean;
	/** Redraw interval while a request is in flight, ms (100 = max 10 redraws/s). */
	refreshMs: number;
	/** Responses kept for `/tps`. */
	historySize: number;
	/** When an agent run with several requests ends, show its averages (⌀) instead of the last request's. */
	roundSummary: boolean;
	/**
	 * "inline": put the meter in the status bar itself (switches omp's status line to a
	 * runtime-only custom layout with the `status` segment after `cost`).
	 * "row": leave omp's status line alone; the meter gets its own row under it.
	 */
	placement: "inline" | "row";
	/** "auto" tries omp's native tokenizer for the final estimate; "chars" uses chars/4 everywhere. */
	estimator: "auto" | "chars";
	/** Show TTFT split for first visible text and live rates per stream kind. */
	showKindBreakdown: boolean;
	/** Show output token count and generation time in done views. */
	showVolume: boolean;
	/** Show prompt token total and cached share in done views. */
	showPrompt: boolean;
	/** Show process-wide main + subagent aggregate in the status bar. */
	showAggregate: boolean;
	/** Show request position within multi-request rounds. */
	showRoundPosition: boolean;
	/** No-delta duration that counts as stalled; 0 disables. */
	stallMs: number;
	/** TTFT above this is marked slow; 0 disables. */
	ttftSlowMs: number;
	/** Calibrate live chars/4 estimates against provider-reported output. */
	calibrate: boolean;
	/** Derive per-model/provider tier thresholds from recent history (min 5 samples). */
	adaptiveTiers: boolean;
	/** Persist finished responses in a JSONL file across sessions. */
	persistHistory: boolean;
	/** Responses kept in the persisted history view. */
	persistHistorySize: number;
}

export const DEFAULT_CONFIG: Readonly<SpeedConfig> = Object.freeze({
	windowMs: 2000,
	minWindowMs: 750,
	minDecodeMs: 250,
	minDecodeTokens: 10,
	colors: true,
	tierHigh: 50,
	tierLow: 10,
	showTtft: true,
	showLiveRate: true,
	showDecode: true,
	refreshMs: 100,
	historySize: 50,
	roundSummary: true,
	placement: "inline",
	estimator: "auto",
	showKindBreakdown: true,
	showVolume: true,
	showPrompt: true,
	showAggregate: true,
	showRoundPosition: true,
	stallMs: 3000,
	ttftSlowMs: 5000,
	calibrate: true,
	adaptiveTiers: true,
	persistHistory: true,
	persistHistorySize: 1000,
});

function num(v: unknown, fallback: number, min: number, max: number): number {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, n));
}

function bool(v: unknown, fallback: boolean): boolean {
	if (typeof v === "boolean") return v;
	if (typeof v === "string") {
		const s = v.trim().toLowerCase();
		if (["true", "1", "yes", "on"].includes(s)) return true;
		if (["false", "0", "no", "off"].includes(s)) return false;
	}
	return fallback;
}

/** Merge raw (possibly string-typed or garbage) settings over defaults. Never throws. */
export function normalizeConfig(raw: unknown): SpeedConfig {
	const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const d = DEFAULT_CONFIG;
	const tierLow = num(r.tierLow, d.tierLow, 0, 100_000);
	let tierHigh = num(r.tierHigh, d.tierHigh, 0, 100_000);
	if (tierHigh < tierLow) tierHigh = tierLow;
	return {
		windowMs: num(r.windowMs, d.windowMs, 250, 60_000),
		minWindowMs: num(r.minWindowMs, d.minWindowMs, 0, 60_000),
		minDecodeMs: num(r.minDecodeMs, d.minDecodeMs, 0, 60_000),
		minDecodeTokens: num(r.minDecodeTokens, d.minDecodeTokens, 0, 1_000_000),
		colors: bool(r.colors, d.colors),
		tierHigh,
		tierLow,
		showTtft: bool(r.showTtft, d.showTtft),
		showLiveRate: bool(r.showLiveRate, d.showLiveRate),
		showDecode: bool(r.showDecode, d.showDecode),
		refreshMs: num(r.refreshMs, d.refreshMs, 50, 5000),
		historySize: Math.round(num(r.historySize, d.historySize, 1, 1000)),
		roundSummary: bool(r.roundSummary, d.roundSummary),
		placement: r.placement === "row" ? "row" : r.placement === "inline" ? "inline" : d.placement,
		estimator: r.estimator === "chars" ? "chars" : "auto",
		showKindBreakdown: bool(r.showKindBreakdown, d.showKindBreakdown),
		showVolume: bool(r.showVolume, d.showVolume),
		showPrompt: bool(r.showPrompt, d.showPrompt),
		showAggregate: bool(r.showAggregate, d.showAggregate),
		showRoundPosition: bool(r.showRoundPosition, d.showRoundPosition),
		stallMs: num(r.stallMs, d.stallMs, 0, 600_000),
		ttftSlowMs: num(r.ttftSlowMs, d.ttftSlowMs, 0, 600_000),
		calibrate: bool(r.calibrate, d.calibrate),
		adaptiveTiers: bool(r.adaptiveTiers, d.adaptiveTiers),
		persistHistory: bool(r.persistHistory, d.persistHistory),
		persistHistorySize: Math.round(num(r.persistHistorySize, d.persistHistorySize, 1, 100_000)),
	};
}
