import { describe, expect, test } from "bun:test";
import { AggregateHub, getSharedHub, type AgentHistoryRecord, type AggregateView } from "../src/aggregate";
import { DEFAULT_CONFIG, normalizeConfig, type SpeedConfig } from "../src/config";
import { CHAR_ESTIMATORS, TokenCalibrator } from "../src/estimate";
import {
	cacheShare,
	formatTokens,
	noPaint,
	promptTokens,
	renderStatus,
	type StatusView,
} from "../src/format";
import {
	formatAgentReport,
	formatCsvReport,
	formatJsonReport,
	formatKindsReport,
	formatModelReport,
	formatReport,
	formatRoundReport,
	History,
	parseHistoryJsonl,
	serializeHistoryRecord,
	summarizeRecords,
	type HistoryRecord,
	type RoundRecord,
} from "../src/history";
import { RequestMeter, type RequestResult } from "../src/meter";
import { addToRound, emptyRound, SpeedTracker } from "../src/tracker";

const TH = { minDecodeMs: 250, minDecodeTokens: 10 };
const cfg: SpeedConfig = { ...DEFAULT_CONFIG };

const rec = (over: Partial<HistoryRecord> = {}): HistoryRecord => ({
	model: "m",
	provider: "p",
	at: 1_700_000_000_000,
	ttftMs: 500,
	ttftByKind: { text: 500, thinking: null, toolcall: null },
	genMs: 1000,
	outputTokens: 100,
	tokenSource: "provider",
	streamedEstimate: 90,
	streamedByKind: { text: 90, thinking: 0, toolcall: 0 },
	firstKind: "text",
	decodeTps: 100,
	outcome: "ok",
	allAtOnce: false,
	inputTokens: null,
	cacheReadTokens: null,
	cacheWriteTokens: null,
	...over,
});

const result = (over: Partial<RequestResult> = {}): RequestResult => rec(over);

function trackerSetup(over: Partial<SpeedConfig> = {}) {
	let now = 0;
	const records: HistoryRecord[] = [];
	const roundRecords: RoundRecord[] = [];
	const config: SpeedConfig = { ...DEFAULT_CONFIG, ...over };
	const tracker = new SpeedTracker({
		now: () => now,
		wallNow: () => 1_700_000_000_000 + now,
		config: () => config,
		estimators: () => CHAR_ESTIMATORS,
		onRecord: r => records.push(r),
		onRoundRecord: r => roundRecords.push(r),
	});
	return {
		tracker,
		config,
		records,
		roundRecords,
		at(t: number) {
			now = t;
		},
	};
}

describe("kind timing, stalls, cache fields", () => {
	test("TTFT split by kind, first kind, and streamed kind totals", () => {
		const m = new RequestMeter(1000, 2000, 500);
		m.delta(1200, 2, "thinking");
		m.delta(1400, 3, "text");
		m.delta(1900, 4, "toolcall");
		m.markEnd(2400);
		const r = m.finalize(2400, { usageOutput: 20, outcome: "ok" }, TH);
		expect(r.ttftMs).toBe(200);
		expect(r.firstKind).toBe("thinking");
		expect(r.ttftByKind).toEqual({ text: 400, thinking: 200, toolcall: 900 });
		expect(r.streamedByKind).toEqual({ text: 3, thinking: 2, toolcall: 4 });
	});

	test("per-kind live rates share the overall window and add up", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.delta(0, 5, "thinking");
		m.delta(0, 5, "text");
		for (let t = 100; t <= 2000; t += 100) {
			m.delta(t, 5, "thinking");
			m.delta(t + 50, 5, "text");
		}
		const kind = m.liveKind(2050);
		expect(m.liveRate(2050)!).toBeCloseTo(100, 5);
		expect(kind.text!).toBeCloseTo(50, 5);
		expect(kind.thinking!).toBeCloseTo(50, 5);
		expect(kind.toolcall).toBe(0);
		expect(kind.text! + kind.thinking!).toBeCloseTo(m.liveRate(2050)!, 5);
	});

	test("stall age starts at the latest delta, not the first", () => {
		const m = new RequestMeter(0, 2000, 500);
		expect(m.stalledMs(1000)).toBeNull();
		m.delta(1000, 5, "text");
		expect(m.stalledMs(2500)).toBe(1500);
		m.delta(2500, 5, "text");
		expect(m.stalledMs(2500)).toBe(0);
	});

	test("prompt and cache counts survive finalize", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.delta(100, 10, "text");
		m.markEnd(1100);
		const r = m.finalize(
			1100,
			{ usageOutput: 20, inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 20, outcome: "ok" },
			TH,
		);
		expect(r.inputTokens).toBe(100);
		expect(r.cacheReadTokens).toBe(80);
		expect(r.cacheWriteTokens).toBe(20);
		expect(promptTokens(r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens)).toBe(200);
		expect(cacheShare(r.inputTokens, r.cacheReadTokens, r.cacheWriteTokens)!).toBeCloseTo(0.4, 5);
	});
});

describe("TokenCalibrator", () => {
	test("learns an EWMA, clamps outliers, skips small samples, and resets", () => {
		const c = new TokenCalibrator();
		expect(c.factor("m1", "p")).toBe(1);
		c.observe("m1", "p", 5, 100);
		expect(c.factor("m1", "p")).toBe(1);
		c.observe("m1", "p", 100, 200);
		expect(c.factor("m1", "p")).toBeCloseTo(2, 5);
		c.observe("m1", "p", 100, 10_000);
		expect(c.factor("m1", "p")).toBeCloseTo(2.5, 5);
		c.observe("m1", "p", 100, 10);
		expect(c.factor("m1", "p")).toBeCloseTo(2.5 + (0.25 - 2.5) * 0.25, 5);
		expect(c.factor("m1", "q")).toBe(1);
		expect(c.factor("m2", "p")).toBe(1);
		c.reset();
		expect(c.factor("m1", "p")).toBe(1);
	});
});

describe("status features", () => {
	test("compact token counts and prompt/cache helpers", () => {
		expect(formatTokens(840)).toBe("840");
		expect(formatTokens(12_345)).toBe("12.3k");
		expect(formatTokens(1_234_567)).toBe("1.2M");
		expect(formatTokens(-1)).toBe("--");
		expect(promptTokens(null, null, null)).toBeNull();
		expect(promptTokens(100, null, null)).toBe(100);
		expect(cacheShare(100, null, null)).toBeNull();
		expect(cacheShare(100, 80, 20)).toBeCloseTo(0.4, 5);
	});

	test("TTFT split and per-kind live rates", () => {
		const v: StatusView = {
			phase: "streaming",
			ttftMs: 500,
			waitingMs: 900,
			liveTps: 20,
			ttftTextMs: 900,
			firstKind: "thinking",
			kindLive: { text: 15, thinking: 5, toolcall: null },
		};
		expect(renderStatus(v, cfg)).toBe("TTFT 500ms · text 900ms · ⇣ 20 tok/s · text 15 · think 5.0");
	});

	test("slow TTFT and stall markers", () => {
		const v: StatusView = {
			phase: "streaming",
			ttftMs: 6000,
			waitingMs: 6000,
			liveTps: 10,
			stalledMs: 3500,
		};
		expect(renderStatus(v, cfg)).toBe("TTFT 6.0s ! · ⇣ 10 tok/s · stalled 3.5s");
	});

	test("volume, prompt/cache, kind shares, and round position", () => {
		const v: StatusView = {
			phase: "done",
			ttftMs: 500,
			decodeTps: 40,
			tokenSource: "provider",
			outcome: "ok",
			ttftTextMs: 900,
			firstKind: "thinking",
			streamedByKind: { text: 30, thinking: 70, toolcall: 0 },
			outputTokens: 1200,
			genMs: 5000,
			inputTokens: 100,
			cacheReadTokens: 80,
			cacheWriteTokens: 20,
			roundIndex: 2,
			roundTotal: 3,
		};
		expect(renderStatus(v, cfg)).toBe(
			"TTFT 500ms · text 900ms · decode 40 tok/s · out 1.2k · gen 5.0s · in 200 · cache 40% · text 30% · think 70% · #2/3",
		);
	});

	test("adaptive tier thresholds override global coloring", () => {
		const paint = (color: string, text: string) => `<${color}>${text}</${color}>`;
		const v: StatusView = { phase: "done", ttftMs: 500, decodeTps: 40, tokenSource: "provider", outcome: "ok" };
		const local = { ...cfg, showTtft: false, showVolume: false, showPrompt: false, showKindBreakdown: false, showRoundPosition: false, showAggregate: false };
		expect(renderStatus(v, local, paint, { thresholds: { tierHigh: 30, tierLow: 20 } })).toBe(
			"<dim>decode</dim> <success>40</success> tok/s",
		);
	});

	test("cumulative aggregate renders before detail fragments in done view", () => {
		const v: StatusView = {
			phase: "done",
			ttftMs: 500,
			decodeTps: 40,
			tokenSource: "provider",
			outcome: "ok",
			outputTokens: 1200,
			genMs: 5000,
		};
		const agg: AggregateView = {
			active: 0,
			streaming: 0,
			subagentStreaming: 0,
			liveTps: null,
			requests: 1,
			subagentRequests: 0,
			totalOutput: 1200,
			decodeTps: 40,
			tokenSource: "provider",
		};
		const text = renderStatus(v, cfg, noPaint, { aggregate: agg })!;
		expect(text).toContain("decode 40 tok/s · Σ 1.2k out · Σ ⌀40 tok/s · out 1.2k");
	});

	test("aggregate live and cumulative view when main is idle", () => {
		const agg: AggregateView = {
			active: 2,
			streaming: 2,
			subagentStreaming: 1,
			liveTps: 120,
			requests: 2,
			subagentRequests: 1,
			totalOutput: 1500,
			decodeTps: 74,
			tokenSource: "provider",
		};
		expect(renderStatus({ phase: "idle" }, cfg, noPaint, { aggregate: agg })).toBe(
			"Σ ⇣ 120 tok/s · 2 streams · Σ 1.5k out · Σ ⌀74 tok/s",
		);
	});
});

describe("reports, history, and persistence", () => {
	test("baseline needs five measurable samples for the same model+provider", () => {
		const h = new History(10);
		for (const d of [10, 20, 30, 40]) h.push(rec({ model: "m1", provider: "p", decodeTps: d }));
		expect(h.baseline("m1", "p")).toBeNull();
		h.push(rec({ model: "m1", provider: "p", decodeTps: 50 }));
		expect(h.baseline("m1", "p")).toBe(30);
		expect(h.baseline("m1", "q")).toBeNull();
	});
	test("model report groups by provider+model and marks estimated groups", () => {
		const out = formatModelReport([
			rec({ model: "m1", provider: "p", outputTokens: 200, genMs: 10_000, decodeTps: 20 }),
			rec({ model: "m1", provider: "p", outputTokens: 400, genMs: 10_000, decodeTps: 40 }),
			rec({ model: "m2", provider: "q", tokenSource: "estimate", decodeTps: 10 }),
		]);
		expect(out).toContain("model/provider groups");
		expect(out).toContain("m1");
		expect(out).toContain("m2");
		expect(out).toContain("est%");
		expect(out).toContain("~ tok/s");
	});
	test("agent report includes roles and binding labels", () => {
		const records: AgentHistoryRecord[] = [
			{ ...rec({ model: "m1" }), role: "main", binding: "bind-main" },
			{ ...rec({ model: "m2" }), role: "subagent", binding: "bind-sub" },
		];
		const out = formatAgentReport(records);
		expect(out).toContain("role");
		expect(out).toContain("main");
		expect(out).toContain("subagent");
		expect(out).toContain("bind-main");
		expect(out).toContain("agent responses");
	});
	test("round report shows token-weighted rounds", () => {
		const round: RoundRecord = {
			startedAt: 1_700_000_000_000,
			endedAt: 1_700_000_001_000,
			requests: 2,
			tokens: 600,
			outputTokens: 604,
			genMs: 10_100,
			ttftMs: 600,
			decodeTps: 60,
			tokenSource: "provider",
			outcome: "ok",
			estimated: false,
		};
		const out = formatRoundReport([round]);
		expect(out).toContain("reqs");
		expect(out).toContain("604");
		expect(out).toContain("60 tok/s");
		expect(out).toContain("1 round · token-weighted decode");
	});
	test("kind report gives streamed shares", () => {
		const out = formatKindsReport([rec({ streamedByKind: { text: 10, thinking: 5, toolcall: 0 } })]);
		expect(out).toContain("text 10 (66.7%)");
		expect(out).toContain("thinking 5 (33.3%)");
		expect(out).toContain("toolcall 0 (0.0%)");
	});
	test("summary percentiles and weighted decode", () => {
		const records = [100, 200, 300, 400, 500].map(v => rec({ ttftMs: v, decodeTps: v / 10 }));
		const s = summarizeRecords(records);
		expect(s.count).toBe(5);
		expect(s.ttft.p50).toBe(300);
		expect(s.ttft.p90).toBeCloseTo(460, 5);
		expect(s.ttft.p95).toBeCloseTo(480, 5);
		expect(s.decode.p50).toBeCloseTo(30, 5);
		expect(s.decode.p90).toBeCloseTo(46, 5);
		expect(s.decode.p95).toBeCloseTo(48, 5);
		expect(s.totalOutputTokens).toBe(500);
		expect(s.weightedDecode!).toBeCloseTo(100, 5);
		expect(s.outcomes.ok).toBe(5);
	});
	test("JSON report is versioned and CSV escapes quoted model names", () => {
		const json = formatJsonReport([rec()]);
		const parsed = JSON.parse(json) as { schema: string; records: HistoryRecord[]; summary: { count: number } };
		expect(parsed.schema).toBe("omp-speedometer.report.v1");
		expect(parsed.records).toHaveLength(1);
		expect(parsed.summary.count).toBe(1);
		const csv = formatCsvReport([rec({ model: 'm,"x' })]);
		expect(csv.split("\n")[0]).toContain("ttftTextMs");
		expect(csv).toContain('"m,""x"');
	});
	test("JSONL round-trips and skips malformed lines", () => {
		const first = rec({ provider: "prov", inputTokens: 100, cacheReadTokens: 80 });
		const second = rec({
			model: "m2",
			provider: "q",
			firstKind: "thinking",
			ttftByKind: { text: null, thinking: 500, toolcall: null },
			streamedByKind: { text: 0, thinking: 20, toolcall: 5 },
		});
		const parsed = parseHistoryJsonl(`${serializeHistoryRecord(first)}bad\n{}\n${serializeHistoryRecord(second)}`);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]).toEqual(first);
		expect(parsed[1]!.provider).toBe("q");
		expect(parsed[1]!.firstKind).toBe("thinking");
		expect(parsed[1]!.streamedByKind.toolcall).toBe(5);
	});
	test("default report adds provider, prompt, and cache columns", () => {
		const out = formatReport([rec({ provider: "prov", inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 20 })]);
		expect(out).toContain("prov");
		expect(out).toContain("provider");
		expect(out).toContain("200");
		expect(out).toContain("40%");
	});
});

describe("round records and tracker wiring", () => {
	test("agentEnd emits one round record and a repeated end does not duplicate it", () => {
		const s = trackerSetup();
		s.tracker.agentStart();
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg = { model: "m", provider: "p", timestamp: 1 };
		s.tracker.assistantStart(msg);
		s.at(500);
		s.tracker.delta("text", "x".repeat(40), msg);
		s.at(1500);
		s.tracker.delta("text", "x".repeat(40), msg);
		s.tracker.assistantEnd({ ...msg, stopReason: "stop", usage: { output: 20 } });
		s.tracker.finalizePending();
		s.tracker.agentEnd();
		expect(s.roundRecords).toHaveLength(1);
		const round = s.roundRecords[0]!;
		expect(round).toMatchObject({
			requests: 1,
			tokens: 20,
			outputTokens: 20,
			genMs: 1000,
			ttftMs: 500,
			decodeTps: 20,
			tokenSource: "provider",
			outcome: "ok",
			estimated: false,
		});
		expect(round.startedAt).toBe(1_700_000_000_000);
		expect(round.endedAt).toBe(1_700_000_001_500);
		s.tracker.agentEnd();
		expect(s.roundRecords).toHaveLength(1);
	});
	test("round outcome keeps the worst outcome", () => {
		const r = emptyRound();
		addToRound(r, result({ outcome: "ok" }));
		addToRound(r, result({ outcome: "aborted" }));
		expect(r.outcome).toBe("aborted");
		addToRound(r, result({ outcome: "error" }));
		expect(r.outcome).toBe("error");
		addToRound(r, result({ outcome: "ok" }));
		expect(r.outcome).toBe("error");
	});
	test("tracker records provider and prompt/cache usage", () => {
		const s = trackerSetup();
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg = { model: "m", provider: "p", timestamp: 1 };
		s.tracker.assistantStart(msg);
		s.at(100);
		s.tracker.delta("text", "x".repeat(40), msg);
		s.at(1100);
		s.tracker.delta("text", "x".repeat(40), msg);
		s.at(2100);
		s.tracker.assistantEnd({ ...msg, stopReason: "stop", usage: { output: 80, input: 100, cacheRead: 80, cacheWrite: 20 } });
		const rec1 = s.tracker.finalizePending()!;
		expect(rec1.provider).toBe("p");
		expect(rec1.inputTokens).toBe(100);
		expect(rec1.cacheReadTokens).toBe(80);
		expect(rec1.cacheWriteTokens).toBe(20);
		expect(rec1.streamedEstimate).toBe(20);
	});
	test("calibration applies to the next request for the same model+provider", () => {
		const s = trackerSetup();
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg1 = { model: "m", provider: "p", timestamp: 1 };
		s.tracker.assistantStart(msg1);
		s.at(100);
		s.tracker.delta("text", "x".repeat(40), msg1);
		s.at(1100);
		s.tracker.delta("text", "x".repeat(40), msg1);
		s.at(2100);
		s.tracker.assistantEnd({ ...msg1, stopReason: "stop", usage: { output: 80 } });
		expect(s.tracker.finalizePending()!.streamedEstimate).toBe(20);
		s.at(5000);
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg2 = { model: "m", provider: "p", timestamp: 2 };
		s.tracker.assistantStart(msg2);
		s.at(5500);
		s.tracker.delta("text", "x".repeat(40), msg2);
		s.at(6500);
		s.tracker.delta("text", "x".repeat(40), msg2);
		s.at(7500);
		s.tracker.assistantEnd({ ...msg2, stopReason: "stop", usage: { output: 80 } });
		expect(s.tracker.finalizePending()!.streamedEstimate).toBe(80);
	});
	test("calibrate=false keeps raw chars/4 stream estimates", () => {
		const s = trackerSetup({ calibrate: false });
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg1 = { model: "m", provider: "p", timestamp: 1 };
		s.tracker.assistantStart(msg1);
		s.at(100);
		s.tracker.delta("text", "x".repeat(40), msg1);
		s.at(1100);
		s.tracker.delta("text", "x".repeat(40), msg1);
		s.at(2100);
		s.tracker.assistantEnd({ ...msg1, stopReason: "stop", usage: { output: 80 } });
		s.tracker.finalizePending();
		s.at(5000);
		s.tracker.providerRequest({ model: "m", provider: "p" }, true);
		const msg2 = { model: "m", provider: "p", timestamp: 2 };
		s.tracker.assistantStart(msg2);
		s.at(5500);
		s.tracker.delta("text", "x".repeat(40), msg2);
		s.at(6500);
		s.tracker.delta("text", "x".repeat(40), msg2);
		s.at(7500);
		s.tracker.assistantEnd({ ...msg2, stopReason: "stop", usage: { output: 80 } });
		expect(s.tracker.finalizePending()!.streamedEstimate).toBe(20);
	});
});

describe("aggregate hub", () => {
	test("sums live rates across main and subagent streams and clears on removal", () => {
		const hub = new AggregateHub();
		const main = new RequestMeter(0, 2000, 500);
		main.delta(0, 5, "text");
		for (let t = 100; t <= 2000; t += 100) main.delta(t, 5, "text");
		const sub = new RequestMeter(0, 2000, 500);
		sub.delta(0, 10, "text");
		for (let t = 100; t <= 2000; t += 100) sub.delta(t, 10, "text");
		hub.setStream("main", "main", main);
		hub.setStream("sub", "subagent", sub);
		const both = hub.view(2050, TH);
		expect(both).toMatchObject({ active: 2, streaming: 2, subagentStreaming: 1, requests: 0, totalOutput: 0 });
		expect(both.liveTps!).toBeCloseTo(150, 5);
		expect(both.decodeTps).toBeNull();
		expect(hub.hasStreaming()).toBe(true);
		hub.removeStream("sub");
		const onlyMain = hub.view(2050, TH);
		expect(onlyMain).toMatchObject({ active: 1, streaming: 1, subagentStreaming: 0 });
		expect(onlyMain.liveTps!).toBeCloseTo(50, 5);
		hub.removeStream("main");
		const none = hub.view(2050, TH);
		expect(none).toMatchObject({ active: 0, streaming: 0, liveTps: null });
		expect(hub.hasStreaming()).toBe(false);
	});
	test("accumulates completed records, keeps subagent records, notifies, and clears", () => {
		const hub = new AggregateHub();
		let notified = 0;
		const remove = hub.addListener(() => notified++);
		const a = hub.addRecord(rec({ model: "m1", provider: "p" }), "main", "b1");
		const b = hub.addRecord(
			rec({ model: "m2", provider: "q", outputTokens: 50, genMs: 1000, decodeTps: 50, tokenSource: "estimate" }),
			"subagent",
			"b2",
		);
		expect(hub.view(0, TH).tokenSource).toBe("estimate");
		const hub2 = new AggregateHub();
		hub2.addRecord(rec({ outputTokens: 0, tokenSource: "estimate" }), "main", "b");
		expect(hub2.view(0, TH).tokenSource).toBe("provider");
		expect(a.role).toBe("main");
		expect(b.role).toBe("subagent");
		expect(b.binding).toBe("b2");
		expect(notified).toBe(2);
		const v = hub.view(0, TH);
		expect(v).toMatchObject({ requests: 2, subagentRequests: 1, totalOutput: 150, tokenSource: "estimate" });
		expect(v.decodeTps!).toBeCloseTo(75, 5);
		expect(hub.last(1)[0]!.model).toBe("m2");
		hub.clearStats();
		expect(hub.view(0, TH)).toMatchObject({ requests: 0, totalOutput: 0, decodeTps: null, tokenSource: "provider" });
		expect(hub.last(10)).toEqual([]);
		expect(notified).toBe(3);
		remove();
		hub.addRecord(rec(), "main", "b3");
		expect(notified).toBe(3);
	});
	test("shared hub is a process-wide singleton", () => {
		expect(getSharedHub()).toBe(getSharedHub());
	});
});

describe("new config keys", () => {
	test("placement defaults to inline and honors explicit row", () => {
		expect(normalizeConfig({}).placement).toBe("inline");
		expect(normalizeConfig({ placement: "inline" }).placement).toBe("inline");
		expect(normalizeConfig({ placement: "row" }).placement).toBe("row");
		expect(normalizeConfig({ placement: "garbage" }).placement).toBe("inline");
	});
	test("compact done budget keeps the aggregate average at narrow widths", () => {
		const v: StatusView = {
			phase: "done",
			ttftMs: 500,
			decodeTps: 40,
			tokenSource: "provider",
			outcome: "ok",
			outputTokens: 1200,
			genMs: 5000,
			inputTokens: 100,
			cacheReadTokens: 80,
			streamedByKind: { text: 30, thinking: 70, toolcall: 0 },
		};
		const agg: AggregateView = {
			active: 0,
			streaming: 0,
			subagentStreaming: 0,
			liveTps: null,
			requests: 1,
			subagentRequests: 0,
			totalOutput: 1200,
			decodeTps: 40,
			tokenSource: "provider",
		};
		const medium = renderStatus(v, cfg, noPaint, { aggregate: agg, compactBudget: 60 })!;
		expect(medium).toContain("Σ ⌀40 tok/s");
		expect(medium).not.toContain("gen 5.0s");
		const short = renderStatus(v, cfg, noPaint, { aggregate: agg, compactBudget: 30 })!;
		expect(short).toContain("Σ ⌀40 tok/s");
		const minimal = renderStatus(v, cfg, noPaint, { aggregate: agg, compactBudget: 10 })!;
		expect(minimal).toBe("⌀40 tok/s");
	});
	test("normalizes booleans, strings, and clamps", () => {
		const c = normalizeConfig({
			showKindBreakdown: "false",
			showVolume: "0",
			showPrompt: "no",
			showAggregate: "off",
			showRoundPosition: "yes",
			stallMs: "4000",
			ttftSlowMs: "9000",
			calibrate: "false",
			adaptiveTiers: "0",
			persistHistory: "false",
			persistHistorySize: "250",
		});
		expect(c.showKindBreakdown).toBe(false);
		expect(c.showVolume).toBe(false);
		expect(c.showPrompt).toBe(false);
		expect(c.showAggregate).toBe(false);
		expect(c.showRoundPosition).toBe(true);
		expect(c.stallMs).toBe(4000);
		expect(c.ttftSlowMs).toBe(9000);
		expect(c.calibrate).toBe(false);
		expect(c.adaptiveTiers).toBe(false);
		expect(c.persistHistory).toBe(false);
		expect(c.persistHistorySize).toBe(250);
	});
});
