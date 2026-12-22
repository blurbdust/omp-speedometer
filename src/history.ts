/** Ring buffers, report formatters, and JSONL persistence helpers. */
import type { AgentHistoryRecord } from "./aggregate";
import { cacheShare, formatMs, formatTokens, formatTps, promptTokens } from "./format";
import type { DeltaKind, Outcome, RequestResult, TokenSource } from "./meter";

export interface HistoryRecord extends RequestResult {
	model: string;
	provider: string;
	/** Wall-clock ms since epoch when the response ended. */
	at: number;
}

export interface RoundRecord {
	/** Wall-clock ms since epoch when the round started/ended. */
	startedAt: number;
	endedAt: number;
	requests: number;
	/** Output tokens of streamed requests (used for the weighted rate). */
	tokens: number;
	/** Output tokens of every request, including unstreamed ones. */
	outputTokens: number;
	genMs: number;
	ttftMs: number | null;
	decodeTps: number | null;
	tokenSource: TokenSource;
	outcome: Outcome;
	estimated: boolean;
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

	/** Median decode for one model/provider, or null until enough samples exist. */
	baseline(model: string | undefined, provider: string | undefined): number | null {
		if (!model) return null;
		const key = provider ?? "?";
		const values = this.#items
			.filter(r => r.model === model && r.provider === key && r.decodeTps !== null)
			.map(r => r.decodeTps!);
		if (values.length < 5) return null;
		return median(values);
	}
}

export class RoundHistory {
	#items: RoundRecord[] = [];
	#cap: number;

	constructor(cap: number) {
		this.#cap = Math.max(1, cap);
	}

	setCap(cap: number): void {
		this.#cap = Math.max(1, cap);
		if (this.#items.length > this.#cap) this.#items.splice(0, this.#items.length - this.#cap);
	}

	push(rec: RoundRecord): void {
		this.#items.push(rec);
		if (this.#items.length > this.#cap) this.#items.shift();
	}

	clear(): void {
		this.#items = [];
	}

	last(n: number): RoundRecord[] {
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

function trunc(s: string, w: number): string {
	return s.length > w ? `${s.slice(0, w - 1)}…` : s;
}

function clock(at: number): string {
	const d = new Date(at);
	return [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, "0")).join(":");
}

function quantile(xs: number[], q: number): number | null {
	if (xs.length === 0) return null;
	const sorted = [...xs].sort((a, b) => a - b);
	if (sorted.length === 1) return sorted[0]!;
	const pos = (sorted.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	if (lo === hi) return sorted[lo]!;
	return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function median(xs: number[]): number | null {
	return quantile(xs, 0.5);
}

function table(header: string[], rows: string[][], numeric: Set<number>): string[] {
	const widths = header.map((h, i) => Math.max(h.length, ...rows.map(row => row[i]?.length ?? 0)));
	const line = (cells: string[]) => cells.map((c, i) => pad(c, widths[i]!, numeric.has(i))).join("  ");
	return [line(header), line(widths.map(w => "─".repeat(w))), ...rows.map(line)];
}

function medianBits(records: HistoryRecord[]): string[] {
	const bits: string[] = [];
	const ttfts = records.filter(r => r.ttftMs !== null).map(r => r.ttftMs!);
	const decodes = records.filter(r => r.decodeTps !== null).map(r => r.decodeTps!);
	if (ttfts.length) bits.push(`median TTFT ${formatMs(median(ttfts)!)}`);
	if (decodes.length) bits.push(`median decode ${formatTps(median(decodes)!)} tok/s`);
	return bits;
}

/** Plain-text table for `/tps`. */
export function formatReport(records: HistoryRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no responses measured yet in this session.";
	const header = ["time", "model", "provider", "TTFT", "decode", "out tok", "count", "gen", "in tok", "cache", "status"];
	const rows = records.map(r => {
		const prompt = promptTokens(r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens);
		const share = cacheShare(r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens);
		return [
			clock(r.at),
			trunc(r.model, 28),
			trunc(r.provider, 12),
			r.ttftMs === null ? "--" : formatMs(r.ttftMs),
			r.decodeTps === null ? "--" : `${formatTps(r.decodeTps)}${r.tokenSource === "estimate" ? "~" : ""} tok/s`,
			String(Math.round(r.outputTokens)),
			r.tokenSource === "provider" ? "provider" : "estimated",
			r.genMs === null ? "--" : formatMs(r.genMs),
			prompt === null ? "--" : formatTokens(prompt),
			share === null ? "--" : `${Math.round(share * 100)}%`,
			r.allAtOnce ? `${r.outcome}, unstreamed` : r.outcome,
		];
	});
	const numeric = new Set([3, 4, 5, 7, 8]);
	const out = table(header, rows, numeric);
	const bits = medianBits(records);
	if (bits.length) out.push("", `${records.length} responses · ${bits.join(" · ")}`);
	out.push("~ = output tokens estimated (provider reported no usage)");
	return out.join("\n");
}

/** Per model+provider grouping for `/tps models`. */
export function formatModelReport(records: HistoryRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no responses measured yet in this session.";
	const groups = new Map<string, HistoryRecord[]>();
	for (const r of records) {
		const key = `${r.provider}\u0000${r.model}`;
		const list = groups.get(key);
		if (list) list.push(r);
		else groups.set(key, [r]);
	}
	const header = ["model", "provider", "n", "TTFT p50", "decode p50", "decode ⌀", "est%"];
	const rows: string[][] = [];
	for (const list of groups.values()) {
		const first = list[0]!;
		const ttfts = list.filter(r => r.ttftMs !== null).map(r => r.ttftMs!);
		const decodes = list.filter(r => r.decodeTps !== null).map(r => r.decodeTps!);
		const streamed = list.filter(r => !r.allAtOnce && r.genMs !== null && r.genMs > 0);
		const gen = streamed.reduce((s, r) => s + r.genMs!, 0);
		const tokens = streamed.reduce((s, r) => s + r.outputTokens, 0);
		const weighted = gen > 0 ? tokens / (gen / 1000) : null;
		const estimated = list.filter(r => r.tokenSource === "estimate").length;
		rows.push([
			trunc(first.model, 28),
			trunc(first.provider, 12),
			String(list.length),
			ttfts.length ? formatMs(median(ttfts)!) : "--",
			decodes.length ? formatTps(median(decodes)!) : "--",
			weighted === null ? "--" : `${formatTps(weighted)}${estimated ? "~" : ""} tok/s`,
			`${Math.round((estimated / list.length) * 100)}%`,
		]);
	}
	const out = table(header, rows, new Set([2, 3, 4, 5, 6]));
	out.push("", `${records.length} responses · ${groups.size} model/provider group${groups.size === 1 ? "" : "s"}`);
	return out.join("\n");
}

/** Cross-agent history for `/tps agents`. */
export function formatAgentReport(records: AgentHistoryRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no agent responses measured yet.";
	const header = ["time", "role", "session", "model", "provider", "TTFT", "decode", "out tok", "gen", "status"];
	const rows = records.map(r => [
		clock(r.at),
		r.role,
		trunc(r.binding, 12),
		trunc(r.model, 24),
		trunc(r.provider, 12),
		r.ttftMs === null ? "--" : formatMs(r.ttftMs),
		r.decodeTps === null ? "--" : `${formatTps(r.decodeTps)}${r.tokenSource === "estimate" ? "~" : ""} tok/s`,
		String(Math.round(r.outputTokens)),
		r.genMs === null ? "--" : formatMs(r.genMs),
		r.allAtOnce ? `${r.outcome}, unstreamed` : r.outcome,
	]);
	const out = table(header, rows, new Set([5, 6, 7, 8]));
	const bits = medianBits(records);
	if (bits.length) out.push("", `${records.length} agent responses · ${bits.join(" · ")}`);
	return out.join("\n");
}

/** Round-level report for `/tps rounds`. */
export function formatRoundReport(records: RoundRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no rounds measured yet in this session.";
	const header = ["ended", "reqs", "out tok", "TTFT", "decode", "gen", "source", "status"];
	const rows = records.map(r => [
		clock(r.endedAt),
		String(r.requests),
		String(Math.round(r.outputTokens)),
		r.ttftMs === null ? "--" : formatMs(r.ttftMs),
		r.decodeTps === null ? "--" : `${formatTps(r.decodeTps)}${r.estimated ? "~" : ""} tok/s`,
		r.genMs > 0 ? formatMs(r.genMs) : "--",
		r.tokenSource === "provider" ? "provider" : "estimated",
		r.outcome,
	]);
	const out = table(header, rows, new Set([1, 2, 3, 4, 5]));
	out.push("", `${records.length} round${records.length === 1 ? "" : "s"} · token-weighted decode`);
	return out.join("\n");
}

/** Stream-kind share summary for `/tps kinds`. */
export function formatKindsReport(records: HistoryRecord[]): string {
	if (records.length === 0) return "omp-speedometer: no responses measured yet in this session.";
	const totals = { text: 0, thinking: 0, toolcall: 0 };
	for (const r of records) {
		totals.text += r.streamedByKind.text;
		totals.thinking += r.streamedByKind.thinking;
		totals.toolcall += r.streamedByKind.toolcall;
	}
	const sum = totals.text + totals.thinking + totals.toolcall;
	if (!(sum > 0)) return "omp-speedometer: no streamed token-kind data in these responses.";
	const share = (n: number) => `${formatTokens(n)} (${((n / sum) * 100).toFixed(1)}%)`;
	return [
		`omp-speedometer: streamed token shares across ${records.length} response${records.length === 1 ? "" : "s"}`,
		`text ${share(totals.text)} · thinking ${share(totals.thinking)} · toolcall ${share(totals.toolcall)}`,
		"streamed estimates only; provider output is not split by kind.",
	].join("\n");
}

export interface ReportSummary {
	count: number;
	outcomes: { ok: number; aborted: number; error: number };
	tokenSources: { provider: number; estimate: number };
	estimated: boolean;
	ttft: { count: number; p50: number | null; p90: number | null; p95: number | null };
	decode: { count: number; p50: number | null; p90: number | null; p95: number | null };
	totalOutputTokens: number;
	weightedDecode: number | null;
	promptTokens: number | null;
	cacheShare: number | null;
}

export function summarizeRecords(records: HistoryRecord[]): ReportSummary {
	const ttfts = records.filter(r => r.ttftMs !== null).map(r => r.ttftMs!);
	const decodes = records.filter(r => r.decodeTps !== null).map(r => r.decodeTps!);
	const streamed = records.filter(r => !r.allAtOnce && r.genMs !== null && r.genMs > 0);
	const gen = streamed.reduce((s, r) => s + r.genMs!, 0);
	const tokens = streamed.reduce((s, r) => s + r.outputTokens, 0);
	const outcomes = { ok: 0, aborted: 0, error: 0 };
	const tokenSources = { provider: 0, estimate: 0 };
	let promptSum = 0;
	let promptCount = 0;
	let cacheReadSum = 0;
	for (const r of records) {
		outcomes[r.outcome]++;
		tokenSources[r.tokenSource]++;
		const p = promptTokens(r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens);
		if (p !== null) {
			promptSum += p;
			promptCount++;
			cacheReadSum += r.cacheReadTokens ?? 0;
		}
	}
	const stat = (xs: number[]) => ({
		count: xs.length,
		p50: quantile(xs, 0.5),
		p90: quantile(xs, 0.9),
		p95: quantile(xs, 0.95),
	});
	return {
		count: records.length,
		outcomes,
		tokenSources,
		estimated: tokenSources.estimate > 0,
		ttft: stat(ttfts),
		decode: stat(decodes),
		totalOutputTokens: records.reduce((s, r) => s + r.outputTokens, 0),
		weightedDecode: gen > 0 ? tokens / (gen / 1000) : null,
		promptTokens: promptCount > 0 ? promptSum : null,
		cacheShare: promptCount > 0 && promptSum > 0 ? cacheReadSum / promptSum : null,
	};
}

export function formatJsonReport(records: HistoryRecord[]): string {
	return JSON.stringify(
		{
			schema: "omp-speedometer.report.v1",
			generatedAt: new Date().toISOString(),
			records,
			summary: summarizeRecords(records),
		},
		null,
		2,
	);
}

function csvCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	const s = String(value);
	return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function formatCsvReport(records: HistoryRecord[]): string {
	const header = [
		"at",
		"time",
		"model",
		"provider",
		"ttftMs",
		"ttftTextMs",
		"ttftThinkingMs",
		"ttftToolcallMs",
		"genMs",
		"outputTokens",
		"tokenSource",
		"streamedEstimate",
		"streamedText",
		"streamedThinking",
		"streamedToolcall",
		"decodeTps",
		"outcome",
		"allAtOnce",
		"inputTokens",
		"cacheReadTokens",
		"cacheWriteTokens",
	];
	const rows = records.map(r => [
		r.at,
		clock(r.at),
		r.model,
		r.provider,
		r.ttftMs,
		r.ttftByKind.text,
		r.ttftByKind.thinking,
		r.ttftByKind.toolcall,
		r.genMs,
		r.outputTokens,
		r.tokenSource,
		r.streamedEstimate,
		r.streamedByKind.text,
		r.streamedByKind.thinking,
		r.streamedByKind.toolcall,
		r.decodeTps,
		r.outcome,
		r.allAtOnce,
		r.inputTokens,
		r.cacheReadTokens,
		r.cacheWriteTokens,
	]);
	return [header.join(","), ...rows.map(row => row.map(csvCell).join(","))].join("\n");
}

function asNumberOrNull(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asKindTimes(v: unknown): RequestResult["ttftByKind"] {
	const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
	return {
		text: asNumberOrNull(r.text),
		thinking: asNumberOrNull(r.thinking),
		toolcall: asNumberOrNull(r.toolcall),
	};
}

function asKindTotals(v: unknown): RequestResult["streamedByKind"] {
	const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
	const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x > 0 ? x : 0);
	return { text: num(r.text), thinking: num(r.thinking), toolcall: num(r.toolcall) };
}

/** Parse one JSONL line; invalid/legacy-shaped lines are skipped. */
export function parseHistoryRecord(raw: unknown): HistoryRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (typeof r.model !== "string" || typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
	const outputTokens = asNumberOrNull(r.outputTokens);
	const streamedEstimate = asNumberOrNull(r.streamedEstimate);
	if (outputTokens === null || streamedEstimate === null) return null;
	const firstKind: DeltaKind | null =
		r.firstKind === "text" ? "text" : r.firstKind === "thinking" ? "thinking" : r.firstKind === "toolcall" ? "toolcall" : null;
	const outcome: Outcome = r.outcome === "aborted" ? "aborted" : r.outcome === "error" ? "error" : "ok";
	const tokenSource: TokenSource = r.tokenSource === "provider" ? "provider" : "estimate";
	return {
		model: r.model,
		provider: typeof r.provider === "string" ? r.provider : "?",
		at: r.at,
		ttftMs: asNumberOrNull(r.ttftMs),
		ttftByKind: asKindTimes(r.ttftByKind),
		genMs: asNumberOrNull(r.genMs),
		outputTokens,
		tokenSource,
		streamedEstimate,
		streamedByKind: asKindTotals(r.streamedByKind),
		firstKind,
		decodeTps: asNumberOrNull(r.decodeTps),
		outcome,
		allAtOnce: r.allAtOnce === true,
		inputTokens: asNumberOrNull(r.inputTokens),
		cacheReadTokens: asNumberOrNull(r.cacheReadTokens),
		cacheWriteTokens: asNumberOrNull(r.cacheWriteTokens),
	};
}

export function parseHistoryJsonl(text: string): HistoryRecord[] {
	const out: HistoryRecord[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const rec = parseHistoryRecord(JSON.parse(trimmed));
			if (rec) out.push(rec);
		} catch {
			// skip malformed lines
		}
	}
	return out;
}

export function serializeHistoryRecord(rec: HistoryRecord): string {
	return `${JSON.stringify(rec)}\n`;
}
