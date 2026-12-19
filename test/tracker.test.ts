import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG, type SpeedConfig } from "../src/config";
import { CHAR_ESTIMATORS } from "../src/estimate";
import type { HistoryRecord } from "../src/history";
import { SpeedTracker } from "../src/tracker";

function setup(over: Partial<SpeedConfig> = {}) {
	let now = 0;
	const records: HistoryRecord[] = [];
	const cfg: SpeedConfig = { ...DEFAULT_CONFIG, ...over };
	const tracker = new SpeedTracker({
		now: () => now,
		wallNow: () => 1_700_000_000_000 + now,
		config: () => cfg,
		estimators: () => CHAR_ESTIMATORS,
		onRecord: r => records.push(r),
	});
	return {
		tracker,
		records,
		at(t: number) {
			now = t;
		},
	};
}

const M = { model: "m1", provider: "p", timestamp: 42 };
const text = (n: number) => "x".repeat(n * 4); // n tokens under chars/4

describe("SpeedTracker", () => {
	test("idle before any request", () => {
		const { tracker } = setup();
		expect(tracker.view()).toEqual({ phase: "idle" });
	});

	test("full request: waiting → streaming → done", () => {
		const s = setup();
		s.at(1000);
		s.tracker.providerRequest({ model: "m1", provider: "p" }, true);
		s.at(1500);
		expect(s.tracker.view()).toEqual({ phase: "waiting", waitingMs: 500 });
		s.tracker.assistantStart(M);
		for (let t = 1840; t <= 11_840; t += 100) {
			s.at(t);
			s.tracker.delta("text", text(2), M);
		}
		const live = s.tracker.view();
		expect(live.phase).toBe("streaming");
		if (live.phase === "streaming") {
			expect(live.ttftMs).toBe(840);
			expect(live.liveTps!).toBeCloseTo(20, 0);
		}
		s.tracker.assistantEnd({ ...M, stopReason: "stop", usage: { output: 580 } });
		s.tracker.finalizePending();
		const done = s.tracker.view();
		expect(done).toMatchObject({ phase: "done", ttftMs: 840, tokenSource: "provider", outcome: "ok" });
		if (done.phase === "done") expect(done.decodeTps!).toBeCloseTo(58, 5);
		expect(s.records).toHaveLength(1);
		expect(s.records[0]!.model).toBe("m1");
	});

	test("tool loop: each provider request is measured separately", () => {
		const s = setup();
		for (const [i, ttft] of [300, 900].entries()) {
			const base = i * 100_000;
			s.at(base);
			s.tracker.providerRequest({ model: "m1" }, true);
			const msg = { ...M, timestamp: i };
			s.tracker.assistantStart(msg);
			s.at(base + ttft);
			s.tracker.delta("toolcall", text(50), msg);
			s.at(base + ttft + 1000);
			s.tracker.delta("toolcall", text(50), msg);
			s.tracker.assistantEnd({ ...msg, stopReason: "toolUse", usage: { output: 100 } });
			s.tracker.finalizePending();
		}
		expect(s.records.map(r => r.ttftMs)).toEqual([300, 900]);
	});

	test("new request resets the display to waiting", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantEnd({ ...M, usage: { output: 5 } });
		s.tracker.finalizePending();
		expect(s.tracker.phase).toBe("done");
		s.at(5000);
		s.tracker.providerRequest({}, true);
		expect(s.tracker.view().phase).toBe("waiting");
	});

	test("idle-time requests (cache warming) don't touch the display", () => {
		const s = setup();
		s.tracker.providerRequest({ model: "m1" }, true);
		s.tracker.assistantEnd({ ...M, usage: { output: 5 } });
		s.tracker.finalizePending();
		s.tracker.providerRequest({ model: "m1" }, false);
		expect(s.tracker.phase).toBe("done");
	});

	test("t_req matched by model when another request slipped in", () => {
		const s = setup();
		s.at(1000);
		s.tracker.providerRequest({ model: "main-model" }, true);
		s.at(1200);
		s.tracker.providerRequest({ model: "advisor-model" }, true); // concurrent side request
		s.at(2000);
		const msg = { model: "main-model", timestamp: 7 };
		s.tracker.assistantStart(msg);
		s.tracker.delta("text", text(1), msg);
		const v = s.tracker.view();
		expect(v.phase === "streaming" && v.ttftMs).toBe(1000);
	});

	test("request while streaming doesn't disturb the live stream", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(100);
		s.tracker.delta("text", text(1), M);
		s.tracker.providerRequest({ model: "other" }, true);
		expect(s.tracker.phase).toBe("streaming");
	});

	test("deltas arriving after message_end (async queue) are still counted", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(500);
		s.tracker.delta("text", text(10), M);
		s.at(3000);
		s.tracker.assistantEnd({ ...M, stopReason: "stop" }); // no usage
		s.at(3001);
		s.tracker.delta("text", text(10), M); // late delivery, same message
		const rec = s.tracker.finalizePending()!;
		expect(rec.tokenSource).toBe("estimate");
		expect(rec.streamedEstimate).toBe(20);
		expect(rec.genMs).toBe(2500);
	});

	test("content estimate preferred when usage is missing", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(500);
		s.tracker.delta("text", "abcd", M);
		s.at(2500);
		s.tracker.assistantEnd({ ...M, content: [{ type: "text", text: text(100) }] });
		const rec = s.tracker.finalizePending()!;
		expect(rec.outputTokens).toBe(100);
		expect(rec.decodeTps!).toBeCloseTo(50, 5);
	});

	test("in-stream retry restarts the measurement", () => {
		const s = setup();
		s.at(0);
		s.tracker.providerRequest({ model: "m1" }, true);
		s.tracker.assistantStart(M);
		s.at(300);
		s.tracker.delta("text", text(5), M);
		s.at(5000);
		s.tracker.providerRequest({ model: "m1" }, true); // retry: new request sent...
		expect(s.tracker.phase).toBe("streaming");
		s.tracker.assistantStart(M); // ...and "start" event restarts the partial
		s.at(5400);
		s.tracker.delta("text", text(5), M);
		const v = s.tracker.view();
		expect(v.phase === "streaming" && v.ttftMs).toBe(400);
	});

	test("cached / non-streamed response: TTFT shown, decode --", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.at(700);
		s.tracker.assistantStart(M);
		s.tracker.assistantEnd({ ...M, stopReason: "stop", usage: { output: 400 } });
		const rec = s.tracker.finalizePending()!;
		expect(rec.ttftMs).toBe(700);
		expect(rec.decodeTps).toBeNull();
		expect(rec.allAtOnce).toBe(true);
	});

	test("aborted mid-stream", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(200);
		s.tracker.delta("thinking", text(4), M);
		s.at(2200);
		s.tracker.delta("thinking", text(40), M);
		s.tracker.assistantEnd({ ...M, stopReason: "aborted" });
		s.tracker.finalizePending();
		expect(s.tracker.view()).toMatchObject({ phase: "done", ttftMs: 200, outcome: "aborted", tokenSource: "estimate" });
	});

	test("agent_end closes a request that never got message_end", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(100);
		s.tracker.delta("text", text(1), M);
		s.at(900);
		s.tracker.agentEnd();
		expect(s.tracker.view()).toMatchObject({ phase: "done", outcome: "error" });
	});

	test("agent_end after a request that never responded", () => {
		const s = setup();
		s.tracker.providerRequest({ model: "m1" }, true);
		s.at(4000);
		s.tracker.agentEnd();
		expect(s.tracker.view()).toMatchObject({ phase: "done", ttftMs: null, decodeTps: null, outcome: "error" });
		expect(s.records).toHaveLength(1);
	});

	test("next request after an error starts clean", () => {
		const s = setup();
		s.tracker.providerRequest({}, true);
		s.tracker.agentEnd();
		s.at(10_000);
		s.tracker.providerRequest({}, true);
		s.tracker.assistantStart(M);
		s.at(10_250);
		s.tracker.delta("text", text(1), M);
		const v = s.tracker.view();
		expect(v.phase === "streaming" && v.ttftMs).toBe(250);
	});

	test("delta without a start (extension loaded mid-stream) doesn't throw", () => {
		const s = setup();
		s.at(10);
		expect(() => s.tracker.delta("text", "hi", M)).not.toThrow();
		expect(s.tracker.phase).toBe("streaming");
	});

	test("finalizePending is a no-op when nothing is pending", () => {
		const s = setup();
		expect(s.tracker.finalizePending()).toBeNull();
	});

	test("a throwing observer doesn't break measurement", () => {
		const cfg = { ...DEFAULT_CONFIG };
		const t = new SpeedTracker({
			now: () => 0,
			wallNow: () => 0,
			config: () => cfg,
			estimators: () => CHAR_ESTIMATORS,
			onRecord: () => {
				throw new Error("boom");
			},
		});
		t.providerRequest({}, true);
		t.assistantEnd({ usage: { output: 1 } });
		expect(() => t.finalizePending()).not.toThrow();
		expect(t.phase).toBe("done");
	});
});
