/**
 * Turns a tracker view into status-bar text. Pure: colouring goes through a
 * `paint` callback (omp's `ctx.ui.theme.fg` at runtime, identity in tests).
 */
import type { SpeedConfig } from "./config";
import type { Outcome, TokenSource } from "./meter";

export type PaintColor = "success" | "warning" | "error" | "muted" | "dim" | "accent";
export type Paint = (color: PaintColor, text: string) => string;
export const noPaint: Paint = (_c, t) => t;

export type StatusView =
	| { phase: "idle" }
	| { phase: "waiting"; waitingMs: number }
	| { phase: "streaming"; ttftMs: number | null; waitingMs: number; liveTps: number | null }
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

export function tierColor(tps: number, cfg: Pick<SpeedConfig, "tierHigh" | "tierLow">): PaintColor {
	if (tps > cfg.tierHigh) return "success";
	if (tps < cfg.tierLow) return "error";
	return "warning";
}

const SEP = " · ";

/** Status text, or undefined to clear the status entry. */
export function renderStatus(view: StatusView, cfg: SpeedConfig, paint: Paint = noPaint): string | undefined {
	if (view.phase === "idle") return undefined;
	const p: Paint = cfg.colors ? paint : noPaint;
	const label = (s: string) => p("dim", s);
	const done = view.phase === "done" ? view : null;
	const rate = (tps: number | null, suffix = "", avg = "") =>
		tps === null ? p("muted", "--") : p(tierColor(tps, cfg), `${avg}${formatTps(tps)}${suffix}`) + " tok/s";

	const parts: string[] = [];
	if (cfg.showTtft) {
		if (view.phase === "waiting") {
			parts.push(`${label("TTFT")} ${p("muted", `${formatMs(view.waitingMs)}…`)}`);
		} else if (view.phase === "streaming" && view.ttftMs === null) {
			parts.push(`${label("TTFT")} ${p("muted", `${formatMs(view.waitingMs)}…`)}`);
		} else {
			const ttft = view.ttftMs;
			parts.push(`${label("TTFT")} ${ttft === null ? p("muted", "--") : `${done?.ttftAveraged ? "⌀" : ""}${formatMs(ttft)}`}`);
		}
	}
	if (view.phase === "streaming" && cfg.showLiveRate && view.ttftMs !== null) {
		parts.push(`${label("⇣")} ${rate(view.liveTps)}`);
	}
	if (view.phase === "done") {
		if (cfg.showDecode) {
			const est = view.tokenSource === "estimate" ? "~" : "";
			parts.push(`${label("decode")} ${rate(view.decodeTps, view.decodeTps === null ? "" : est, view.decodeAveraged ? "⌀" : "")}`);
		}
		if (view.outcome !== "ok") parts.push(p("muted", view.outcome));
	}
	return parts.length > 0 ? parts.join(SEP) : undefined;
}
