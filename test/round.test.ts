import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type SpeedConfig } from "../src/config";
import { CHAR_ESTIMATORS } from "../src/estimate";
import { renderStatus } from "../src/format";
import type { RequestResult } from "../src/meter";
import { computeInlineLayout, FALLBACK_DEFAULT_PRESET, insertStatusSegment } from "../src/placement";
import { addToRound, emptyRound, roundDecode, roundTtft, SpeedTracker } from "../src/tracker";

const TH = { minDecodeMs: 250, minDecodeTokens: 10 };

function setup(over: Partial<SpeedConfig> = {}) {
	let now = 0;
	const cfg: SpeedConfig = { ...DEFAULT_CONFIG, ...over };
	const tracker = new SpeedTracker({
		now: () => now,
		wallNow: () => now,
		config: () => cfg,
		estimators: () => CHAR_ESTIMATORS,
	});
	/** One request: TTFT `ttft`, `tokens` provider tokens over `genMs`. */
	const request = (start: number, ttft: number, genMs: number, tokens: number, ts: number) => {
		now = start;
		tracker.providerRequest({ model: "m" }, true);
		const msg = { model: "m", timestamp: ts };
		tracker.assistantStart(msg);
		now = start + ttft;
		tracker.delta("text", "abcd", msg);
		now = start + ttft + genMs;
		if (genMs > 0) tracker.delta("text", "abcd", msg);
		tracker.assistantEnd({ ...msg, stopReason: "stop", usage: { output: tokens } });
		tracker.finalizePending();
	};
	return { tracker, cfg, request, at: (t: number) => (now = t) };
}

const res = (over: Partial<RequestResult>): RequestResult => ({
	ttftMs: 500,
	ttftByKind: { text: 500, thinking: null, toolcall: null },
	genMs: 1000,
	outputTokens: 50,
	tokenSource: "provider",
	streamedEstimate: 50,
	streamedByKind: { text: 50, thinking: 0, toolcall: 0 },
	firstKind: "text",
	decodeTps: 50,
	outcome: "ok",
	allAtOnce: false,
	inputTokens: null,
	cacheReadTokens: null,
	cacheWriteTokens: null,
	...over,
});

describe("round math", () => {
	test("token-weighted, not a mean of per-request rates", () => {
		const r = emptyRound();
		addToRound(r, res({ outputTokens: 900, genMs: 9000 })); // 100 tok/s
		addToRound(r, res({ outputTokens: 10, genMs: 1000 })); // 10 tok/s
		expect(roundDecode(r, TH)!).toBeCloseTo(91, 5); // 910 / 10 s
	});

	test("short requests that are individually -- still count", () => {
		const r = emptyRound();
		for (let i = 0; i < 4; i++) addToRound(r, res({ outputTokens: 6, genMs: 150, decodeTps: null }));
		expect(roundDecode(r, TH)!).toBeCloseTo(40, 5); // 24 tokens / 0.6 s
	});

	test("unstreamed responses add TTFT but no tokens/time", () => {
		const r = emptyRound();
		addToRound(r, res({ ttftMs: 1000, outputTokens: 500, genMs: 0, allAtOnce: true }));
		addToRound(r, res({ ttftMs: 3000 }));
		expect(roundTtft(r)).toBe(2000);
		expect(r.tokens).toBe(50);
	});

	test("estimated if any streamed request was estimated", () => {
		const r = emptyRound();
		addToRound(r, res({}));
		addToRound(r, res({ tokenSource: "estimate" }));
		expect(r.estimated).toBe(true);
	});
});

describe("round display", () => {
	test("end of a multi-request round shows averages (the original --)", () => {
		const s = setup();
		s.tracker.agentStart();
		s.request(0, 400, 10_000, 600, 1); // 60 tok/s
		s.request(20_000, 800, 100, 4, 2); // tiny final answer → individually --
		expect(s.tracker.view()).toMatchObject({ phase: "done", decodeAveraged: true }); // mid-round fallback
		s.tracker.agentEnd();
		const v = s.tracker.view();
		expect(v).toMatchObject({ phase: "done", ttftAveraged: true, decodeAveraged: true, ttftMs: 600 });
		if (v.phase === "done") expect(v.decodeTps!).toBeCloseTo(604 / 10.1, 5);
		expect(renderStatus(v, s.cfg)).toBe("TTFT ⌀600ms · decode ⌀60 tok/s · out 604 · gen 10.1s · #2/2");
	});

	test("single-request round is shown as-is", () => {
		const s = setup();
		s.tracker.agentStart();
		s.request(0, 400, 10_000, 600, 1);
		s.tracker.agentEnd();
		expect(renderStatus(s.tracker.view(), s.cfg)).toBe("TTFT 400ms · decode 60 tok/s · out 600 · gen 10.0s");
	});

	test("mid-round: a measurable last request is shown as-is", () => {
		const s = setup();
		s.tracker.agentStart();
		s.request(0, 400, 10_000, 600, 1);
		s.request(20_000, 300, 5000, 200, 2);
		expect(renderStatus(s.tracker.view(), s.cfg)).toBe("TTFT 300ms · decode 40 tok/s · out 200 · gen 5.0s · #2");
	});

	test("roundSummary=false keeps per-request behaviour", () => {
		const s = setup({ roundSummary: false });
		s.tracker.agentStart();
		s.request(0, 400, 10_000, 600, 1);
		s.request(20_000, 800, 100, 4, 2);
		s.tracker.agentEnd();
		expect(renderStatus(s.tracker.view(), s.cfg)).toBe("TTFT 800ms · decode -- · out 4 · gen 100ms · #2");
	});

	test("next round starts fresh", () => {
		const s = setup();
		s.tracker.agentStart();
		s.request(0, 400, 10_000, 600, 1);
		s.request(20_000, 800, 100, 4, 2);
		s.tracker.agentEnd();
		s.tracker.agentStart();
		expect(s.tracker.round.requests).toBe(0);
		s.request(50_000, 100, 1000, 30, 3);
		s.tracker.agentEnd();
		expect(renderStatus(s.tracker.view(), s.cfg)).toBe("TTFT 100ms · decode 30 tok/s · out 30 · gen 1.0s");
	});

	test("missed agent_start: a request after a finished round opens a new one", () => {
		const s = setup();
		s.request(0, 400, 10_000, 600, 1);
		s.request(20_000, 800, 100, 4, 2);
		s.tracker.agentEnd();
		s.request(50_000, 100, 1000, 30, 3);
		expect(s.tracker.round.requests).toBe(1);
	});
});

describe("inline placement layout", () => {
	test("status goes right after cost (left of the context gauge)", () => {
		expect(insertStatusSegment(["model", "context_pct", "cost"])).toEqual(["model", "context_pct", "cost", "status"]);
		expect(insertStatusSegment(["cost", "path"])).toEqual(["cost", "status", "path"]);
		expect(insertStatusSegment(["model"])).toEqual(["model", "status"]);
	});

	test("default preset → custom with the same segments, separator and options", () => {
		const l = computeInlineLayout({ preset: "default", separatorConfigured: false }, FALLBACK_DEFAULT_PRESET)!;
		expect(l.leftSegments.at(-1)).toBe("status");
		expect(l.leftSegments.slice(0, -1)).toEqual(FALLBACK_DEFAULT_PRESET.leftSegments);
		expect(l.rightSegments).toEqual(["session_name"]);
		expect(l.separator).toBe("powerline-thin");
		expect(l.segmentOptions?.path).toMatchObject({ abbreviate: true, maxLength: 40 });
	});

	test("user segment options win over preset ones; user separator kept", () => {
		const l = computeInlineLayout(
			{
				preset: "default",
				separatorConfigured: true,
				segmentOptions: { path: { maxLength: 80 } },
			},
			FALLBACK_DEFAULT_PRESET,
		)!;
		expect(l.separator).toBeUndefined();
		expect(l.segmentOptions?.path).toMatchObject({ abbreviate: true, maxLength: 80 });
	});

	test("custom preset uses the user's own segments, untouched otherwise", () => {
		const l = computeInlineLayout(
			{ preset: "custom", leftSegments: ["model", "cost"], rightSegments: ["time"], separatorConfigured: false },
			FALLBACK_DEFAULT_PRESET,
		)!;
		expect(l).toEqual({ leftSegments: ["model", "cost", "status"], rightSegments: ["time"] });
	});

	test("user already placed status → leave it alone", () => {
		expect(
			computeInlineLayout(
				{ preset: "custom", leftSegments: ["status"], rightSegments: [], separatorConfigured: false },
				FALLBACK_DEFAULT_PRESET,
			),
		).toBeNull();
	});
});
