/**
 * Pure timing math for one model response. No omp imports, no clocks: every
 * method takes the timestamp (ms, monotonic) from the caller so tests can drive
 * time deterministically.
 */

export type DeltaKind = "text" | "thinking" | "toolcall";
export type Outcome = "ok" | "aborted" | "error";
export type TokenSource = "provider" | "estimate";

/**
 * Sliding-window token rate measured over elapsed wall time.
 *
 * rate(now) = tokens that arrived in (windowStart, now] / (now - windowStart)
 * where windowStart = max(now - windowMs, tFirst).
 *
 * - The denominator is wall time, never the gap between chunks, so a stall
 *   followed by a big flush is averaged over the whole window instead of
 *   producing a spike.
 * - The sample at exactly tFirst is excluded (strict `>`): its tokens were
 *   generated during TTFT, before the window opened.
 * - Nothing is reported until `minWindowMs` has elapsed since tFirst.
 */
export class RollingRate {
	readonly windowMs: number;
	readonly minWindowMs: number;
	#times: number[] = [];
	#tokens: number[] = [];
	#head = 0;
	#sum = 0;

	constructor(windowMs: number, minWindowMs: number) {
		this.windowMs = Math.max(1, windowMs);
		this.minWindowMs = Math.max(0, minWindowMs);
	}

	add(t: number, tokens: number): void {
		if (!(tokens > 0)) return;
		this.#times.push(t);
		this.#tokens.push(tokens);
		this.#sum += tokens;
	}

	/** Tokens per second, or null while the window is too young to be meaningful. */
	rate(now: number, tFirst: number | null): number | null {
		if (tFirst === null) return null;
		if (now - tFirst < this.minWindowMs) return null;
		const windowStart = Math.max(now - this.windowMs, tFirst);
		const span = now - windowStart;
		if (span <= 0) return null;
		this.#prune(windowStart);
		return this.#sum / (span / 1000);
	}

	/** Drop samples at or before `cutoff`; compacts the backing arrays occasionally. */
	#prune(cutoff: number): void {
		while (this.#head < this.#times.length && this.#times[this.#head]! <= cutoff) {
			this.#sum -= this.#tokens[this.#head]!;
			this.#head++;
		}
		if (this.#head > 512 && this.#head * 2 > this.#times.length) {
			this.#times = this.#times.slice(this.#head);
			this.#tokens = this.#tokens.slice(this.#head);
			this.#head = 0;
		}
		if (this.#head === this.#times.length) this.#sum = 0; // kill float drift
	}
}

export interface DecodeThresholds {
	/** Generation spans shorter than this are too noisy to report. */
	minDecodeMs: number;
	/** Responses with fewer output tokens than this are too noisy to report. */
	minDecodeTokens: number;
}

/** output tokens / generation seconds, or null when the sample is too small. */
export function computeDecode(tokens: number, genMs: number, th: DecodeThresholds): number | null {
	if (!Number.isFinite(tokens) || !Number.isFinite(genMs)) return null;
	if (genMs < th.minDecodeMs || tokens < th.minDecodeTokens) return null;
	return tokens / (genMs / 1000);
}

export interface FinalInfo {
	/** Provider-reported `usage.output` (already includes reasoning tokens in omp). */
	usageOutput?: number;
	/** Provider-reported reasoning subset of `usageOutput`, when known. */
	reasoningTokens?: number;
	/** Estimate over the finished message content (used when usage is missing). */
	contentEstimate?: number;
	outcome: Outcome;
}

export interface RequestResult {
	ttftMs: number | null;
	genMs: number | null;
	outputTokens: number;
	tokenSource: TokenSource;
	/** Estimated tokens observed in streamed deltas (always available). */
	streamedEstimate: number;
	decodeTps: number | null;
	outcome: Outcome;
	/** True when content arrived in one go (no streamed deltas). */
	allAtOnce: boolean;
}

/** Timestamps + counters for one provider request. */
export class RequestMeter {
	readonly tReq: number;
	tFirst: number | null = null;
	tEnd: number | null = null;
	estTokens = 0;
	sawThinking = false;
	deltaCount = 0;
	readonly rolling: RollingRate;

	constructor(tReq: number, windowMs: number, minWindowMs: number) {
		this.tReq = tReq;
		this.rolling = new RollingRate(windowMs, minWindowMs);
	}

	delta(t: number, tokens: number, kind: DeltaKind): void {
		if (this.tFirst === null) this.tFirst = t;
		this.deltaCount++;
		if (kind === "thinking") this.sawThinking = true;
		if (tokens > 0) {
			this.estTokens += tokens;
			this.rolling.add(t, tokens);
		}
	}

	ttftMs(): number | null {
		return this.tFirst === null ? null : Math.max(0, this.tFirst - this.tReq);
	}

	liveRate(now: number): number | null {
		return this.rolling.rate(now, this.tFirst);
	}

	markEnd(t: number): void {
		if (this.tEnd === null) this.tEnd = t;
	}

	finalize(now: number, info: FinalInfo, th: DecodeThresholds): RequestResult {
		const tEnd = this.tEnd ?? now;
		let tFirst = this.tFirst;
		let allAtOnce = false;
		const hasOutput = (info.usageOutput ?? 0) > 0 || (info.contentEstimate ?? 0) > 0 || this.estTokens > 0;
		if (tFirst === null && hasOutput) {
			// Nothing streamed but content exists: it arrived all at once at the end.
			tFirst = tEnd;
			allAtOnce = true;
		}
		// Late-delivered deltas can be stamped after the end; clamp.
		if (tFirst !== null && tFirst > tEnd) tFirst = tEnd;

		let outputTokens: number;
		let tokenSource: TokenSource;
		if (info.usageOutput !== undefined && info.usageOutput > 0) {
			outputTokens = info.usageOutput;
			// Reasoning that never streamed (hidden/encrypted thinking) was generated
			// during TTFT, not during t_first..t_end, so it must not inflate decode.
			if (!this.sawThinking && info.reasoningTokens && info.reasoningTokens > 0) {
				outputTokens = Math.max(0, outputTokens - info.reasoningTokens);
			}
			tokenSource = "provider";
		} else {
			const content = info.contentEstimate ?? 0;
			outputTokens = content > 0 ? content : this.estTokens;
			tokenSource = "estimate";
		}

		const genMs = tFirst === null ? null : tEnd - tFirst;
		const decodeTps = genMs === null || allAtOnce ? null : computeDecode(outputTokens, genMs, th);
		return {
			ttftMs: tFirst === null ? null : Math.max(0, tFirst - this.tReq),
			genMs,
			outputTokens,
			tokenSource,
			streamedEstimate: this.estTokens,
			decodeTps,
			outcome: info.outcome,
			allAtOnce,
		};
	}
}
