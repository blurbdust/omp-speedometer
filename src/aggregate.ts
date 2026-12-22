/**
 * Process-wide aggregation across main and subagent bindings. omp re-runs the
 * extension factory per session, so the shared hub lives on `globalThis`.
 * Pure except for that registry: all clocks are passed in by callers.
 */
import type { HistoryRecord } from "./history";
import {
	computeDecode,
	type DecodeThresholds,
	type RequestMeter,
	type RequestResult,
	type TokenSource,
} from "./meter";

export type AggregateRole = "main" | "subagent";

export interface AgentHistoryRecord extends HistoryRecord {
	role: AggregateRole;
	/** Unique extension-binding id (session id when available). */
	binding: string;
}

export interface AggregateView {
	/** Active streams, including those waiting for their first delta. */
	active: number;
	/** Streams that have produced at least one delta. */
	streaming: number;
	subagentStreaming: number;
	/** Sum of live rates over all streaming requests, or null if none is measurable yet. */
	liveTps: number | null;
	requests: number;
	subagentRequests: number;
	/** Output tokens over all completed requests, including unstreamed ones. */
	totalOutput: number;
	/** Token-weighted decode across all completed streamed requests. */
	decodeTps: number | null;
	tokenSource: TokenSource;
}

interface ActiveStream {
	role: AggregateRole;
	model?: string;
	provider?: string;
	meter: RequestMeter;
}

const RECORD_CAP = 200;

export class AggregateHub {
	#active = new Map<string, ActiveStream>();
	#records: AgentHistoryRecord[] = [];
	#listeners = new Set<() => void>();
	#requests = 0;
	#subagentRequests = 0;
	#totalOutput = 0;
	#ttftSum = 0;
	#ttftCount = 0;
	#streamedTokens = 0;
	#genMs = 0;
	#estimated = false;

	setStream(id: string, role: AggregateRole, meter: RequestMeter, model?: string, provider?: string): void {
		this.#active.set(id, { role, model, provider, meter });
		this.#notify();
	}

	removeStream(id: string): void {
		if (this.#active.delete(id)) this.#notify();
	}

	addRecord(rec: HistoryRecord, role: AggregateRole, binding: string): AgentHistoryRecord {
		const stored: AgentHistoryRecord = { ...rec, model: rec.model, provider: rec.provider, role, binding };
		this.#records.push(stored);
		if (this.#records.length > RECORD_CAP) this.#records.shift();
		this.#requests++;
		if (role === "subagent") this.#subagentRequests++;
		this.#totalOutput += rec.outputTokens;
		if (rec.ttftMs !== null) {
			this.#ttftSum += rec.ttftMs;
			this.#ttftCount++;
		}
		if (!rec.allAtOnce && rec.genMs !== null && rec.genMs > 0) {
			this.#streamedTokens += rec.outputTokens;
			this.#genMs += rec.genMs;
		}
		if (rec.tokenSource === "estimate" && rec.outputTokens > 0) this.#estimated = true;
		this.#notify();
		return stored;
	}

	view(now: number, th: DecodeThresholds): AggregateView {
		let active = 0;
		let streaming = 0;
		let subagentStreaming = 0;
		let sum = 0;
		let gotRate = false;
		for (const entry of this.#active.values()) {
			active++;
			if (entry.meter.tFirst === null) continue;
			streaming++;
			if (entry.role === "subagent") subagentStreaming++;
			const rate = entry.meter.liveRate(now);
			if (rate !== null) {
				sum += rate;
				gotRate = true;
			}
		}
		return {
			active,
			streaming,
			subagentStreaming,
			liveTps: gotRate ? sum : null,
			requests: this.#requests,
			subagentRequests: this.#subagentRequests,
			totalOutput: this.#totalOutput,
			decodeTps: computeDecode(this.#streamedTokens, this.#genMs, th),
			tokenSource: this.#estimated ? "estimate" : "provider",
		};
	}

	hasStreaming(): boolean {
		for (const entry of this.#active.values()) if (entry.meter.tFirst !== null) return true;
		return false;
	}

	last(n: number): AgentHistoryRecord[] {
		return this.#records.slice(-Math.max(0, n));
	}

	get requests(): number {
		return this.#requests;
	}

	clearStats(): void {
		this.#records = [];
		this.#requests = 0;
		this.#subagentRequests = 0;
		this.#totalOutput = 0;
		this.#ttftSum = 0;
		this.#ttftCount = 0;
		this.#streamedTokens = 0;
		this.#genMs = 0;
		this.#estimated = false;
		this.#notify();
	}

	addListener(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#notify(): void {
		for (const listener of [...this.#listeners]) {
			try {
				listener();
			} catch {
				// observers must not break the hub
			}
		}
	}
}

const SHARED_KEY = Symbol.for("omp-speedometer.aggregate.hub");

/** One hub per omp process, even when the extension factory is loaded per binding. */
export function getSharedHub(): AggregateHub {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const existing = g[SHARED_KEY] as AggregateHub | undefined;
	if (existing && typeof existing.view === "function") return existing;
	const hub = new AggregateHub();
	g[SHARED_KEY] = hub;
	return hub;
}
