/**
 * Per-session state machine that maps omp's event stream onto RequestMeter.
 * Still pure (injected clocks, no omp imports) so ordering edge cases are testable.
 *
 * Phases:  idle → waiting → streaming → ending → done → waiting → ...
 *
 * Event mapping (done in index.ts):
 *   before_provider_request         → providerRequest()   (t_req)
 *   message_start (assistant)       → assistantStart()
 *   message_update "start"          → assistantStart()    (in-stream retry restart)
 *   message_update *_delta          → delta()             (t_first, live rate)
 *   message_end (assistant)         → assistantEnd()      (t_end), then finalizePending() on the next macrotask
 *   agent_end                       → agentEnd()
 */
import type { SpeedConfig } from "./config";
import { type Estimators, generatedText } from "./estimate";
import type { StatusView } from "./format";
import type { HistoryRecord } from "./history";
import {
	computeDecode,
	type DecodeThresholds,
	type DeltaKind,
	type FinalInfo,
	type Outcome,
	RequestMeter,
	type RequestResult,
} from "./meter";

export interface ModelRef {
	model?: string;
	provider?: string;
}

export interface MessageRef extends ModelRef {
	timestamp?: number;
}

export interface FinalMessage extends MessageRef {
	stopReason?: string;
	usage?: { output?: number; reasoningTokens?: number };
	content?: unknown;
}

interface Pending extends ModelRef {
	t: number;
}

type Phase = "idle" | "waiting" | "streaming" | "ending" | "done";

export interface TrackerDeps {
	now: () => number;
	wallNow: () => number;
	config: () => SpeedConfig;
	estimators: () => Estimators;
	onRecord?: (rec: HistoryRecord) => void;
}

const MAX_PENDING = 8;
const PENDING_TTL_MS = 10 * 60_000;

/** Running totals over one agent run (one user prompt, possibly many requests). */
export interface RoundTotals {
	requests: number;
	/** Output tokens of requests that actually streamed. */
	tokens: number;
	/** Their summed generation time (t_end - t_first). */
	genMs: number;
	ttftSum: number;
	ttftCount: number;
	/** Any streamed request used an estimated count. */
	estimated: boolean;
}

export const emptyRound = (): RoundTotals => ({
	requests: 0,
	tokens: 0,
	genMs: 0,
	ttftSum: 0,
	ttftCount: 0,
	estimated: false,
});

export function addToRound(round: RoundTotals, r: RequestResult): void {
	round.requests++;
	if (r.ttftMs !== null) {
		round.ttftSum += r.ttftMs;
		round.ttftCount++;
	}
	// Unstreamed responses have no generation span; they'd only add tokens with zero time.
	if (!r.allAtOnce && r.genMs !== null && r.genMs > 0) {
		round.tokens += r.outputTokens;
		round.genMs += r.genMs;
		if (r.tokenSource === "estimate") round.estimated = true;
	}
}

/**
 * Token-weighted round speed: total output tokens / total generation time.
 * Short requests that are individually too noisy still count toward it.
 */
export function roundDecode(round: RoundTotals, th: DecodeThresholds): number | null {
	return computeDecode(round.tokens, round.genMs, th);
}

export function roundTtft(round: RoundTotals): number | null {
	return round.ttftCount > 0 ? round.ttftSum / round.ttftCount : null;
}

export function outcomeOf(stopReason: string | undefined): Outcome {
	if (stopReason === "aborted") return "aborted";
	if (stopReason === "error") return "error";
	return "ok";
}

export class SpeedTracker {
	#deps: TrackerDeps;
	#phase: Phase = "idle";
	#pending: Pending[] = [];
	#waitingSince = 0;
	#meter: RequestMeter | null = null;
	#msg: MessageRef = {};
	#final: FinalMessage | null = null;
	#last: RequestResult | null = null;
	#round: RoundTotals = emptyRound();
	/** The agent run finished: the display shows the round summary. */
	#roundDone = false;

	constructor(deps: TrackerDeps) {
		this.#deps = deps;
	}

	get phase(): Phase {
		return this.#phase;
	}

	/** True while the status changes with time (needs the redraw ticker). */
	get active(): boolean {
		return this.#phase === "waiting" || this.#phase === "streaming" || this.#phase === "ending";
	}

	/** True once the current request has produced its first delta. */
	get hasFirstToken(): boolean {
		return this.#meter?.tFirst != null;
	}

	get lastResult(): RequestResult | null {
		return this.#last;
	}

	reset(): void {
		this.#phase = "idle";
		this.#pending = [];
		this.#meter = null;
		this.#final = null;
		this.#last = null;
		this.#msg = {};
		this.#round = emptyRound();
		this.#roundDone = false;
	}

	get round(): Readonly<RoundTotals> {
		return this.#round;
	}

	/** A new agent run (user prompt) began. */
	agentStart(): void {
		if (this.#phase === "ending") this.finalizePending();
		this.#round = emptyRound();
		this.#roundDone = false;
	}

	/**
	 * A provider request is about to be sent. `agentActive` is false for requests
	 * the session makes while idle (prompt-cache warming); those are remembered
	 * but don't change the display.
	 */
	providerRequest(ref: ModelRef, agentActive: boolean): void {
		const t = this.#deps.now();
		this.#pending = this.#pending.filter(p => t - p.t < PENDING_TTL_MS);
		this.#pending.push({ t, model: ref.model, provider: ref.provider });
		if (this.#pending.length > MAX_PENDING) this.#pending.shift();
		if (!agentActive) return;
		if (this.#phase === "ending") this.finalizePending();
		if (this.#phase === "streaming") return; // concurrent side request; don't disturb the live stream
		if (this.#roundDone) this.agentStart(); // agent_start missed; start the new round here
		this.#phase = "waiting";
		this.#waitingSince = t;
	}

	/** An assistant message (or a retry of one) began streaming. */
	assistantStart(msg: MessageRef): void {
		if (this.#phase === "ending") this.finalizePending();
		const cfg = this.#deps.config();
		const tReq = this.#takePending(msg) ?? (this.#phase === "waiting" ? this.#waitingSince : this.#deps.now());
		this.#meter = new RequestMeter(tReq, cfg.windowMs, cfg.minWindowMs);
		this.#msg = { model: msg.model, provider: msg.provider, timestamp: msg.timestamp };
		this.#final = null;
		this.#phase = "streaming";
	}

	delta(kind: DeltaKind, text: string, msg: MessageRef): void {
		if (this.#phase === "ending" && !this.#sameMessage(msg)) this.finalizePending();
		if (!this.#meter || (this.#phase !== "streaming" && this.#phase !== "ending")) this.assistantStart(msg);
		this.#meter!.delta(this.#deps.now(), this.#deps.estimators().delta(text), kind);
	}

	/** The assistant message finished. Call finalizePending() soon after (next macrotask). */
	assistantEnd(msg: FinalMessage): void {
		if (this.#phase === "ending") this.finalizePending();
		if (!this.#meter || this.#phase !== "streaming") this.assistantStart(msg);
		this.#meter!.markEnd(this.#deps.now());
		this.#final = msg;
		this.#phase = "ending";
	}

	/** Compute and record the finished request, if one is waiting. */
	finalizePending(): HistoryRecord | null {
		if (this.#phase !== "ending" || !this.#meter) return null;
		const cfg = this.#deps.config();
		const msg = this.#final ?? {};
		const usageOutput = typeof msg.usage?.output === "number" ? msg.usage.output : undefined;
		const info: FinalInfo = {
			usageOutput,
			reasoningTokens: typeof msg.usage?.reasoningTokens === "number" ? msg.usage.reasoningTokens : undefined,
			outcome: outcomeOf(msg.stopReason),
		};
		if (!(usageOutput && usageOutput > 0)) {
			const text = generatedText(msg.content);
			if (text) info.contentEstimate = this.#deps.estimators().final(text);
		}
		const result = this.#meter.finalize(this.#deps.now(), info, cfg);
		return this.#record(result, msg.model ?? this.#msg.model);
	}

	/** The agent loop ended. Close anything left open. */
	agentEnd(): void {
		if (this.#phase === "ending") {
			this.finalizePending();
		} else if (this.#phase === "streaming" && this.#meter) {
			// message_end never arrived; close with what we measured.
			this.#meter.markEnd(this.#deps.now());
			this.#final = { stopReason: "error" };
			this.#phase = "ending";
			this.finalizePending();
		} else if (this.#phase === "waiting") {
			// Request sent, nothing came back.
			const meter = new RequestMeter(this.#waitingSince, 1, 0);
			meter.markEnd(this.#deps.now());
			const cfg = this.#deps.config();
			this.#record(meter.finalize(this.#deps.now(), { outcome: "error" }, cfg), this.#pending.at(-1)?.model);
		}
		if (this.#round.requests > 0) this.#roundDone = true;
	}

	view(): StatusView {
		const now = this.#deps.now();
		switch (this.#phase) {
			case "idle":
				return { phase: "idle" };
			case "waiting":
				return { phase: "waiting", waitingMs: now - this.#waitingSince };
			case "streaming":
			case "ending": {
				const m = this.#meter!;
				return {
					phase: "streaming",
					ttftMs: m.ttftMs(),
					waitingMs: now - m.tReq,
					liveTps: m.liveRate(this.#phase === "ending" ? (m.tEnd ?? now) : now),
				};
			}
			case "done": {
				const r = this.#last!;
				const cfg = this.#deps.config();
				const multi = cfg.roundSummary && this.#round.requests > 1;
				if (multi && this.#roundDone) {
					// Round over: average across every request in it.
					return {
						phase: "done",
						ttftMs: roundTtft(this.#round),
						decodeTps: roundDecode(this.#round, cfg),
						tokenSource: this.#round.estimated ? "estimate" : "provider",
						outcome: r.outcome,
						ttftAveraged: true,
						decodeAveraged: true,
					};
				}
				if (multi && r.decodeTps === null) {
					// Mid-round, the last request was too short to measure: show the round so far.
					const avg = roundDecode(this.#round, cfg);
					if (avg !== null) {
						return {
							phase: "done",
							ttftMs: r.ttftMs,
							decodeTps: avg,
							tokenSource: this.#round.estimated ? "estimate" : "provider",
							outcome: r.outcome,
							decodeAveraged: true,
						};
					}
				}
				return {
					phase: "done",
					ttftMs: r.ttftMs,
					decodeTps: r.decodeTps,
					tokenSource: r.tokenSource,
					outcome: r.outcome,
				};
			}
		}
	}

	#record(result: RequestResult, model: string | undefined): HistoryRecord {
		const rec: HistoryRecord = { ...result, model: model ?? "?", at: this.#deps.wallNow() };
		this.#last = result;
		addToRound(this.#round, result);
		this.#phase = "done";
		this.#meter = null;
		this.#final = null;
		try {
			this.#deps.onRecord?.(rec);
		} catch {
			// observer errors must not break measurement
		}
		return rec;
	}

	#sameMessage(msg: MessageRef): boolean {
		return msg.timestamp !== undefined && msg.timestamp === this.#msg.timestamp;
	}

	/**
	 * Pick the send time of the provider request that produced `msg`: the newest
	 * pending request for the same model, else the newest one. Consumes it and
	 * everything older.
	 */
	#takePending(msg: ModelRef): number | undefined {
		if (this.#pending.length === 0) return undefined;
		let idx = -1;
		for (let i = this.#pending.length - 1; i >= 0; i--) {
			const p = this.#pending[i]!;
			const modelOk = !msg.model || !p.model || p.model === msg.model;
			const providerOk = !msg.provider || !p.provider || p.provider === msg.provider;
			if (modelOk && providerOk) {
				idx = i;
				break;
			}
		}
		if (idx === -1) idx = this.#pending.length - 1;
		const t = this.#pending[idx]!.t;
		this.#pending.splice(0, idx + 1);
		return t;
	}
}
