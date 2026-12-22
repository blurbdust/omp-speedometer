import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, normalizeConfig } from "../src/config";
import { charsPer4, generatedText } from "../src/estimate";
import { formatMs, formatTps, renderStatus, tierColor } from "../src/format";
import { formatReport, History, type HistoryRecord } from "../src/history";

const cfg = { ...DEFAULT_CONFIG };

describe("formatMs", () => {
	test("ms under 1s, seconds with 1 decimal above", () => {
		expect(formatMs(840)).toBe("840ms");
		expect(formatMs(999.4)).toBe("999ms");
		expect(formatMs(1000)).toBe("1.0s");
		expect(formatMs(1440)).toBe("1.4s");
		expect(formatMs(-1)).toBe("--");
	});
});

describe("formatTps", () => {
	test("integers from 10, one decimal below", () => {
		expect(formatTps(62.4)).toBe("62");
		expect(formatTps(4.24)).toBe("4.2");
		expect(formatTps(Number.NaN)).toBe("--");
	});
});

describe("tierColor", () => {
	test("green >50, yellow 10–50, red <10", () => {
		expect(tierColor(51, cfg)).toBe("success");
		expect(tierColor(50, cfg)).toBe("warning");
		expect(tierColor(10, cfg)).toBe("warning");
		expect(tierColor(9.9, cfg)).toBe("error");
	});
});

describe("renderStatus", () => {
	test("idle clears the status", () => {
		expect(renderStatus({ phase: "idle" }, cfg)).toBeUndefined();
	});
	test("waiting", () => {
		expect(renderStatus({ phase: "waiting", waitingMs: 1200 }, cfg)).toBe("TTFT 1.2s…");
	});
	test("streaming", () => {
		expect(renderStatus({ phase: "streaming", ttftMs: 840, waitingMs: 3000, liveTps: 62.3 }, cfg)).toBe(
			"TTFT 840ms · ⇣ 62 tok/s",
		);
		expect(renderStatus({ phase: "streaming", ttftMs: 840, waitingMs: 900, liveTps: null }, cfg)).toBe(
			"TTFT 840ms · ⇣ --",
		);
	});
	test("done, provider and estimated", () => {
		const base = { phase: "done", ttftMs: 840, decodeTps: 58.2, outcome: "ok" } as const;
		expect(renderStatus({ ...base, tokenSource: "provider" }, cfg)).toBe("TTFT 840ms · decode 58 tok/s");
		expect(renderStatus({ ...base, tokenSource: "estimate" }, cfg)).toBe("TTFT 840ms · decode 58~ tok/s");
		expect(renderStatus({ ...base, decodeTps: null, tokenSource: "provider" }, cfg)).toBe("TTFT 840ms · decode --");
	});
	test("aborted is flagged", () => {
		expect(
			renderStatus({ phase: "done", ttftMs: null, decodeTps: null, tokenSource: "estimate", outcome: "aborted" }, cfg),
		).toBe("TTFT -- · decode -- · aborted");
	});
	test("hide metrics", () => {
		const v = { phase: "done", ttftMs: 840, decodeTps: 58, tokenSource: "provider", outcome: "ok" } as const;
		expect(renderStatus(v, { ...cfg, showTtft: false })).toBe("decode 58 tok/s");
		expect(renderStatus(v, { ...cfg, showTtft: false, showDecode: false })).toBeUndefined();
	});
	test("paint applies tier colour, and colors=false bypasses it", () => {
		const paint = (c: string, t: string) => `<${c}>${t}</${c}>`;
		const v = { phase: "streaming", ttftMs: 100, waitingMs: 0, liveTps: 5 } as const;
		expect(renderStatus(v, cfg, paint)).toContain("<error>5.0</error>");
		expect(renderStatus(v, { ...cfg, colors: false }, paint)).toBe("TTFT 100ms · ⇣ 5.0 tok/s");
	});
});

describe("normalizeConfig", () => {
	test("defaults for garbage", () => {
		expect(normalizeConfig(undefined)).toEqual({ ...DEFAULT_CONFIG });
		expect(normalizeConfig({ windowMs: "abc", colors: 7 })).toEqual({ ...DEFAULT_CONFIG });
	});
	test("coerces strings and clamps", () => {
		const c = normalizeConfig({ windowMs: "5000", colors: "false", refreshMs: 1, estimator: "chars" });
		expect(c.windowMs).toBe(5000);
		expect(c.colors).toBe(false);
		expect(c.refreshMs).toBe(50);
		expect(c.estimator).toBe("chars");
	});
	test("tierHigh never below tierLow", () => {
		const c = normalizeConfig({ tierLow: 80, tierHigh: 20 });
		expect(c.tierHigh).toBe(80);
	});
});

describe("estimation", () => {
	test("chars/4 is fractional", () => {
		expect(charsPer4("ab")).toBe(0.5);
		expect(charsPer4("")).toBe(0);
	});
	test("generatedText collects text, thinking and tool args", () => {
		const s = generatedText([
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: "hi" },
			{ type: "toolCall", arguments: { a: 1 } },
			{ type: "image", data: "zzzz" },
			null,
		]);
		expect(s).toBe('hmmhi{"a":1}');
		expect(generatedText("nope")).toBe("");
	});
});

describe("history + report", () => {
	const rec = (i: number, over: Partial<HistoryRecord> = {}): HistoryRecord => ({
		model: `model-${i}`,
		provider: "p",
		at: 0,
		ttftMs: 800,
		ttftByKind: { text: 800, thinking: null, toolcall: null },
		genMs: 10_000,
		outputTokens: 580,
		tokenSource: "provider",
		streamedEstimate: 560,
		streamedByKind: { text: 560, thinking: 0, toolcall: 0 },
		firstKind: "text",
		decodeTps: 58,
		outcome: "ok",
		allAtOnce: false,
		inputTokens: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
		...over,
	});

	test("ring buffer keeps the newest", () => {
		const h = new History(3);
		for (let i = 0; i < 5; i++) h.push(rec(i));
		expect(h.last(10).map(r => r.model)).toEqual(["model-2", "model-3", "model-4"]);
		h.setCap(1);
		expect(h.last(10).map(r => r.model)).toEqual(["model-4"]);
	});

	test("report shows source and estimates", () => {
		const out = formatReport([rec(1), rec(2, { tokenSource: "estimate", decodeTps: 40 }), rec(3, { decodeTps: null })]);
		expect(out).toContain("provider");
		expect(out).toContain("estimated");
		expect(out).toContain("40~ tok/s");
		expect(out).toContain("median decode");
	});

	test("empty report", () => {
		expect(formatReport([])).toContain("no responses");
	});
});
