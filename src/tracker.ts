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
import { type Estimators, TokenCalibrator, generatedText } from "./estimate";
import type { StatusView } from "./format";
import type { HistoryRecord, RoundRecord } from "./history";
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
	usage?: {
		output?: number;
		reasoningTokens?: number;
		input?: number;
		cacheRead?: number;
		cacheWrite?: number;
		inputTokens?: number;
		cacheReadTokens?: number;
		cacheWriteTokens?: number;
	};
	content?: unknown;
}

function usageNumber(usage: FinalMessage["usage"], ...keys: string[]): number | undefined {
	if (!usage) return undefined;
	const r = usage as Record<string, unknown>;
	for (const key of keys) {
		const value = r[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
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
	onRoundRecord?: (rec: RoundRecord) => void;
}

const MAX_PENDING = 8;
const PENDING_TTL_MS = 10 * 60_000;

/** Running totals over one agent run (one user prompt, possibly many requests). */
export interface RoundTotals {
	/** Wall-clock ms since epoch for the round boundaries. */
	startedAt: number;
	endedAt: number | null;
	requests: number;
	/** Output tokens of requests that actually streamed. */
	tokens: number;
	/** Output tokens of every request, including unstreamed ones. */
	outputTokens: number;
	/** Their summed generation time (t_end - t_first). */
	genMs: number;
	ttftSum: number;
	ttftCount: number;
	/** Streamed tokens per kind across the round. */
	streamedByKind: RequestResult["streamedByKind"];
	/** Summed prompt/cache counts for requests that reported them. */
	inputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	promptCount: number;
	/** Any streamed request used an estimated count. */
	estimated: boolean;
	/** Worst outcome in the round: error > aborted > ok. */
	outcome: Outcome;
}

export const emptyRound = (): RoundTotals => ({
	startedAt: 0,
	endedAt: null,
	requests: 0,
	tokens: 0,
	outputTokens: 0,
	genMs: 0,
	ttftSum: 0,
	ttftCount: 0,
	streamedByKind: { text: 0, thinking: 0, toolcall: 0 },
	inputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	promptCount: 0,
	estimated: false,
	outcome: "ok",
});

export function addToRound(round: RoundTotals, r: RequestResult): void {
	round.requests++;
	round.outputTokens += r.outputTokens;
	round.streamedByKind.text += r.streamedByKind.text;
	round.streamedByKind.thinking += r.streamedByKind.thinking;
	round.streamedByKind.toolcall += r.streamedByKind.toolcall;
	if (r.inputTokens !== null || r.cacheReadTokens !== null || r.cacheWriteTokens !== null) {
		round.promptCount++;
		round.inputTokens += r.inputTokens ?? 0;
		round.cacheReadTokens += r.cacheReadTokens ?? 0;
		round.cacheWriteTokens += r.cacheWriteTokens ?? 0;
	}
	if (r.outcome === "error") round.outcome = "error";
	else if (r.outcome === "aborted" && round.outcome === "ok") round.outcome = "aborted";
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

/** Finalize a completed round into its history record, or null if it never ended. */
export function roundRecord(round: Readonly<RoundTotals>, cfg: DecodeThresholds): RoundRecord | null {
	if (round.endedAt === null || round.requests === 0) return null;
	return {
		startedAt: round.startedAt,
		endedAt: round.endedAt,
		requests: round.requests,
		tokens: round.tokens,
		outputTokens: round.outputTokens,
		genMs: round.genMs,
		ttftMs: roundTtft(round),
		decodeTps: roundDecode(round, cfg),
		tokenSource: round.estimated ? "estimate" : "provider",
		outcome: round.outcome,
		estimated: round.estimated,
	};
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
	#lastModel: string | undefined;
	#lastProvider: string | undefined;
	#round: RoundTotals = emptyRound();
	/** The agent run finished: the display shows the round summary. */
	#roundDone = false;
	#calibrator = new TokenCalibrator();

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

	/** Active request meter for the process-wide aggregate hub. */
	get currentMeter(): RequestMeter | null {
		return this.#meter;
	}

	reset(): void {
		this.#phase = "idle";
		this.#pending = [];
		this.#meter = null;
		this.#final = null;
		this.#last = null;
		this.#lastModel = undefined;
		this.#lastProvider = undefined;
		this.#msg = {};
		this.#round = emptyRound();
		this.#roundDone = false;
		this.#calibrator.reset();
	}

	get round(): Readonly<RoundTotals> {
		return this.#round;
	}

	/** A new agent run (user prompt) began. */
	agentStart(): void {
		if (this.#phase === "ending") this.finalizePending();
		this.#round = { ...emptyRound(), startedAt: this.#deps.wallNow() };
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
		if (this.#round.startedAt === 0) this.#round.startedAt = this.#deps.wallNow();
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
		const raw = this.#deps.estimators().delta(text);
		const factor = this.#deps.config().calibrate ? this.#calibrator.factor(this.#msg.model, this.#msg.provider) : 1;
		this.#meter!.delta(this.#deps.now(), raw * factor, kind);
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
		const usageOutput = usageNumber(msg.usage, "output");
		const info: FinalInfo = {
			usageOutput,
			reasoningTokens: usageNumber(msg.usage, "reasoningTokens"),
			inputTokens: usageNumber(msg.usage, "input", "inputTokens"),
			cacheReadTokens: usageNumber(msg.usage, "cacheRead", "cacheReadTokens"),
			cacheWriteTokens: usageNumber(msg.usage, "cacheWrite", "cacheWriteTokens"),
			outcome: outcomeOf(msg.stopReason),
		};
		if (!(usageOutput && usageOutput > 0)) {
			const text = generatedText(msg.content);
			if (text) info.contentEstimate = this.#deps.estimators().final(text);
		}
		const result = this.#meter.finalize(this.#deps.now(), info, cfg);
		return this.#record(result, msg.model ?? this.#msg.model, msg.provider ?? this.#msg.provider);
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
			const lastPending = this.#pending.at(-1);
			this.#record(meter.finalize(this.#deps.now(), { outcome: "error" }, cfg), lastPending?.model, lastPending?.provider);
		}
		if (this.#round.requests > 0 && !this.#roundDone) {
			this.#roundDone = true;
			this.#round.endedAt = this.#deps.wallNow();
			const rec = roundRecord(this.#round, this.#deps.config());
			if (rec) {
				try {
					this.#deps.onRoundRecord?.(rec);
				} catch {
					// observer errors must not break measurement
				}
			}
		}
	}

	view(): StatusView {
		const now = this.#deps.now();
		const cfg = this.#deps.config();
		switch (this.#phase) {
			case "idle":
				return { phase: "idle" };
			case "waiting": {
				const v: Extract<StatusView, { phase: "waiting" }> = { phase: "waiting", waitingMs: now - this.#waitingSince };
				if (this.#round.requests >= 1) v.roundIndex = this.#round.requests + 1;
				return v;
			}
			case "streaming":
			case "ending": {
				const m = this.#meter!;
				const at = this.#phase === "ending" ? (m.tEnd ?? now) : now;
				const stalled = this.#phase === "streaming" ? m.stalledMs(now) : null;
				const v: Extract<StatusView, { phase: "streaming" }> = {
					phase: "streaming",
					ttftMs: m.ttftMs(),
					waitingMs: now - m.tReq,
					liveTps: m.liveRate(at),
					ttftTextMs: m.ttftMsForKind("text"),
					firstKind: m.firstKind,
					kindLive: m.liveKind(at),
					stalledMs: stalled !== null && cfg.stallMs > 0 && stalled > cfg.stallMs ? stalled : null,
					model: this.#msg.model,
					provider: this.#msg.provider,
				};
				if (this.#round.requests >= 1) v.roundIndex = this.#round.requests + 1;
				return v;
			}
			case "done": {
				const r = this.#last!;
				const multi = cfg.roundSummary && this.#round.requests > 1;
				const common = {
					ttftTextMs: r.ttftByKind.text,
					firstKind: r.firstKind,
					streamedByKind: r.streamedByKind,
					model: this.#lastModel,
					provider: this.#lastProvider,
					inputTokens: r.inputTokens,
					cacheReadTokens: r.cacheReadTokens,
					cacheWriteTokens: r.cacheWriteTokens,
				};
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
						...common,
						streamedByKind: this.#round.streamedByKind,
						inputTokens: this.#round.promptCount > 0 ? this.#round.inputTokens : null,
						cacheReadTokens: this.#round.promptCount > 0 ? this.#round.cacheReadTokens : null,
						cacheWriteTokens: this.#round.promptCount > 0 ? this.#round.cacheWriteTokens : null,
						outputTokens: this.#round.outputTokens,
						genMs: this.#round.genMs,
						roundIndex: this.#round.requests,
						roundTotal: this.#round.requests,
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
							...common,
							streamedByKind: this.#round.streamedByKind,
							inputTokens: this.#round.promptCount > 0 ? this.#round.inputTokens : null,
							cacheReadTokens: this.#round.promptCount > 0 ? this.#round.cacheReadTokens : null,
							cacheWriteTokens: this.#round.promptCount > 0 ? this.#round.cacheWriteTokens : null,
							outputTokens: this.#round.outputTokens,
							genMs: this.#round.genMs,
							roundIndex: this.#round.requests,
						};
					}
				}
				const v: Extract<StatusView, { phase: "done" }> = {
					phase: "done",
					ttftMs: r.ttftMs,
					decodeTps: r.decodeTps,
					tokenSource: r.tokenSource,
					outcome: r.outcome,
					...common,
					outputTokens: r.outputTokens,
					genMs: r.genMs,
				};
				if (this.#round.requests > 1) v.roundIndex = this.#round.requests;
				return v;
			}
		}
	}

	#record(result: RequestResult, model: string | undefined, provider: string | undefined): HistoryRecord {
		const rec: HistoryRecord = {
			...result,
			model: model ?? "?",
			provider: provider ?? "?",
			at: this.#deps.wallNow(),
		};
		if (this.#round.startedAt === 0) this.#round.startedAt = this.#deps.wallNow();
		this.#last = result;
		this.#lastModel = model ?? "?";
		this.#lastProvider = provider ?? "?";
		addToRound(this.#round, result);
		if (this.#deps.config().calibrate && result.tokenSource === "provider") {
			this.#calibrator.observe(model, provider, result.streamedEstimate, result.outputTokens);
		}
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
