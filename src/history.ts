/** Ring buffer of finished responses and the `/tps` report formatter. */
import { formatMs, formatTps } from "./format";
import type { RequestResult } from "./meter";

export interface HistoryRecord extends RequestResult {
	model: string;
	/** Wall-clock ms since epoch when the response ended. */
	at: number;
}

export class History {
	#items: HistoryRecord[] = [];
	#cap: number;

	constructor(cap: number) {
		this.#cap = Math.max(1, cap);
	}

	setCap(cap: number): void {
		this.#cap = Math.max(1, cap);
		if (this.#items.length > this.#cap) this.#items.splice(0, this.#items.length - this.#cap);
	}

	push(rec: HistoryRecord): void {
		this.#items.push(rec);
		if (this.#items.length > this.#cap) this.#items.shift();
	}

	clear(): void {
		this.#items = [];
	}

	/** Newest last. */
	last(n: number): HistoryRecord[] {
		return this.#items.slice(-Math.max(0, n));
	}

	get size(): number {
		return this.#items.length;
	}
}

function pad(s: string, w: number, right = false): string {
	if (s.length >= w) return s;
	return right ? s.padStart(w) : s.padEnd(w);
}

function clock(at: number): string {
	const d = new Date(at);
	return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

/** Plain-text table for `/tps`. */
export function formatReport(records: HistoryRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no responses measured yet in this session.";
	const header = ["time", "model", "TTFT", "decode", "out tok", "count", "gen", "status"];
	const rows = records.map(r => [
		clock(r.at),
		r.model.length > 28 ? `${r.model.slice(0, 27)}…` : r.model,
		r.ttftMs === null ? "--" : formatMs(r.ttftMs),
		r.decodeTps === null ? "--" : `${formatTps(r.decodeTps)}${r.tokenSource === "estimate" ? "~" : ""} tok/s`,
		String(Math.round(r.outputTokens)),
		r.tokenSource === "provider" ? "provider" : "estimated",
		r.genMs === null ? "--" : formatMs(r.genMs),
		r.allAtOnce ? `${r.outcome}, unstreamed` : r.outcome,
	]);
	const numeric = new Set([2, 3, 4, 6]);
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map(row => row[i]!.length)));
	const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i]!, numeric.has(i))).join("  ");
	const out = [line(header), line(widths.map(w => "─".repeat(w))), ...rows.map(line)];

	const decodes = records.filter(r => r.decodeTps !== null).map(r => r.decodeTps!);
	const ttfts = records.filter(r => r.ttftMs !== null).map(r => r.ttftMs!);
	if (decodes.length > 0 || ttfts.length > 0) {
		const median = (xs: number[]) => {
			const s = [...xs].sort((a, b) => a - b);
			const m = s.length >> 1;
			return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
		};
		const bits: string[] = [];
		if (ttfts.length) bits.push(`median TTFT ${formatMs(median(ttfts))}`);
		if (decodes.length) bits.push(`median decode ${formatTps(median(decodes))} tok/s`);
		out.push("", `${records.length} responses · ${bits.join(" · ")}`);
	}
	out.push("~ = output tokens estimated (provider reported no usage)");
	return out.join("\n");
}
