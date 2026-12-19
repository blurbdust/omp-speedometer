import { describe, expect, test } from "bun:test";
import { computeDecode, RequestMeter, RollingRate } from "../src/meter";

const TH = { minDecodeMs: 250, minDecodeTokens: 10 };

describe("RollingRate", () => {
	test("steady stream converges to the true rate", () => {
		const r = new RollingRate(2000, 500);
		// 5 tokens every 100 ms = 50 tok/s, first sample at t=1000
		for (let t = 1000; t <= 6000; t += 100) r.add(t, 5);
		expect(r.rate(6000, 1000)!).toBeCloseTo(50, 0);
	});

	test("nothing shown before the minimum window", () => {
		const r = new RollingRate(2000, 750);
		r.add(0, 5);
		r.add(100, 5);
		expect(r.rate(500, 0)).toBeNull();
		expect(r.rate(800, 0)).not.toBeNull();
	});

	test("null before the first token", () => {
		const r = new RollingRate(2000, 0);
		expect(r.rate(1000, null)).toBeNull();
	});

	test("young stream divides by time since first token, not the full window", () => {
		const r = new RollingRate(2000, 500);
		for (let t = 0; t <= 1000; t += 100) r.add(t, 5); // 50 tok/s
		// window opened at tFirst=0; first sample (generated during TTFT) excluded
		expect(r.rate(1000, 0)!).toBeCloseTo(50, 0);
	});

	test("first chunk is excluded so a big initial flush cannot spike the rate", () => {
		const r = new RollingRate(2000, 500);
		r.add(0, 400); // TTFT flush
		for (let t = 100; t <= 1000; t += 100) r.add(t, 3); // 30 tok/s afterwards
		expect(r.rate(1000, 0)!).toBeCloseTo(30, 0);
	});

	test("stall then flush is averaged over wall time (no 5000 tok/s spike)", () => {
		const r = new RollingRate(2000, 500);
		for (let t = 0; t <= 2000; t += 100) r.add(t, 5); // steady 50 tok/s
		// 3 s stall, then 500 tokens land in one chunk at t=5000
		r.add(5000, 500);
		const rate = r.rate(5000, 0)!;
		// a chunk-gap measure would give 500 tokens / ~1 ms; wall-time window gives 500/2s
		expect(rate).toBeCloseTo(250, 0);
		expect(rate).toBeLessThanOrEqual(500 / 2);
	});

	test("rate decays to zero while the stream stalls", () => {
		const r = new RollingRate(2000, 500);
		for (let t = 0; t <= 2000; t += 100) r.add(t, 5);
		expect(r.rate(3000, 0)!).toBeLessThan(30);
		expect(r.rate(4100, 0)).toBe(0);
	});

	test("long streams stay accurate after array compaction", () => {
		const r = new RollingRate(1000, 0);
		// 100 tok/s for 2 minutes, querying as we go so pruning/compaction runs
		for (let t = 0; t <= 120_000; t += 10) {
			r.add(t, 1);
			if (t % 1000 === 0 && t > 0) expect(r.rate(t, 0)!).toBeCloseTo(100, 0);
		}
	});

	test("zero/negative token samples are ignored", () => {
		const r = new RollingRate(2000, 0);
		r.add(100, 0);
		r.add(200, -3);
		expect(r.rate(1000, 0)).toBe(0);
	});
});

describe("computeDecode", () => {
	test("tokens per second of generation time", () => {
		expect(computeDecode(580, 10_000, TH)).toBeCloseTo(58, 5);
	});
	test("too short a generation is noise", () => {
		expect(computeDecode(100, 200, TH)).toBeNull();
	});
	test("too few tokens is noise", () => {
		expect(computeDecode(9, 5000, TH)).toBeNull();
	});
	test("thresholds are inclusive at the boundary", () => {
		expect(computeDecode(10, 250, TH)).toBeCloseTo(40, 5);
	});
	test("non-finite inputs", () => {
		expect(computeDecode(Number.NaN, 1000, TH)).toBeNull();
		expect(computeDecode(100, Number.POSITIVE_INFINITY, TH)).toBeNull();
	});
});

describe("RequestMeter", () => {
	const streamed = () => {
		const m = new RequestMeter(1000, 2000, 500);
		// first delta 840 ms after the request
		for (let t = 1840; t <= 11_840; t += 100) m.delta(t, 1.5, "text");
		m.markEnd(11_840);
		return m;
	};

	test("TTFT = t_first - t_req", () => {
		const m = streamed();
		expect(m.ttftMs()).toBe(840);
	});

	test("decode uses provider usage and excludes TTFT", () => {
		const r = streamed().finalize(99_999, { usageOutput: 580, outcome: "ok" }, TH);
		expect(r.tokenSource).toBe("provider");
		expect(r.genMs).toBe(10_000);
		expect(r.decodeTps!).toBeCloseTo(58, 5);
		expect(r.ttftMs).toBe(840);
	});

	test("falls back to the content estimate, then to streamed deltas", () => {
		const withContent = streamed().finalize(0, { usageOutput: 0, contentEstimate: 400, outcome: "ok" }, TH);
		expect(withContent.tokenSource).toBe("estimate");
		expect(withContent.outputTokens).toBe(400);
		expect(withContent.decodeTps!).toBeCloseTo(40, 5);

		const deltasOnly = streamed().finalize(0, { outcome: "ok" }, TH);
		expect(deltasOnly.tokenSource).toBe("estimate");
		expect(deltasOnly.outputTokens).toBeCloseTo(101 * 1.5, 5);
	});

	test("hidden reasoning (no thinking deltas) is excluded from decode", () => {
		const r = streamed().finalize(0, { usageOutput: 1580, reasoningTokens: 1000, outcome: "ok" }, TH);
		expect(r.outputTokens).toBe(580);
	});

	test("streamed reasoning stays in the decode count", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.delta(500, 10, "thinking");
		m.delta(10_500, 10, "text");
		m.markEnd(10_500);
		const r = m.finalize(0, { usageOutput: 1000, reasoningTokens: 600, outcome: "ok" }, TH);
		expect(r.outputTokens).toBe(1000);
		expect(r.decodeTps!).toBeCloseTo(100, 5);
	});

	test("all-at-once response: TTFT measured, rates --", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.markEnd(1200);
		const r = m.finalize(1200, { usageOutput: 300, outcome: "ok" }, TH);
		expect(r.allAtOnce).toBe(true);
		expect(r.ttftMs).toBe(1200);
		expect(r.decodeTps).toBeNull();
	});

	test("short burst under 250 ms shows --", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.delta(500, 20, "text");
		m.delta(600, 20, "text");
		m.markEnd(650);
		expect(m.finalize(650, { usageOutput: 40, outcome: "ok" }, TH).decodeTps).toBeNull();
	});

	test("aborted before first token: no TTFT, no decode, no crash", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.markEnd(3000);
		const r = m.finalize(3000, { outcome: "aborted" }, TH);
		expect(r.ttftMs).toBeNull();
		expect(r.decodeTps).toBeNull();
		expect(r.outcome).toBe("aborted");
	});

	test("aborted mid-stream keeps what was measured", () => {
		const m = new RequestMeter(0, 2000, 500);
		for (let t = 400; t <= 3400; t += 100) m.delta(t, 2, "text");
		m.markEnd(3400);
		const r = m.finalize(3400, { usageOutput: 0, outcome: "aborted" }, TH);
		expect(r.ttftMs).toBe(400);
		expect(r.tokenSource).toBe("estimate");
		expect(r.decodeTps!).toBeCloseTo(62 / 3, 5);
	});

	test("late-stamped deltas are clamped to t_end", () => {
		const m = new RequestMeter(0, 2000, 500);
		m.markEnd(1000);
		m.delta(1003, 5, "text"); // delivered after message_end
		const r = m.finalize(1003, { usageOutput: 5, outcome: "ok" }, TH);
		expect(r.ttftMs).toBe(1000);
		expect(r.genMs).toBe(0);
		expect(r.decodeTps).toBeNull();
	});
});
