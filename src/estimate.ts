/**
 * Token estimation. Providers only report usage at the end of a stream, so
 * live rates need an estimate per delta.
 *
 * Two estimators, kept behind one function type so either can be swapped:
 * - `charsPer4` is used for every streamed delta: cheap and, being fractional, it
 *   doesn't overcount when a word or JSON fragment is split across deltas.
 * - a real BPE tokenizer (omp's native one, when it can be loaded) is used only
 *   on the finished message, as the fallback when the provider reports no usage.
 *   Tokenizing each fragment separately would overcount split tokens.
 */

export type TokenEstimator = (text: string) => number;

/** ~4 characters per token; fractional on purpose (sums stay unbiased). */
export const charsPer4: TokenEstimator = text => text.length / 4;

/**
 * Learns how far the cheap chars/4 stream estimate is from provider-reported
 * output, keyed by provider + model. Factors are clamped and updated with a
 * slow EWMA so one odd response cannot blow up the live rate.
 */
export class TokenCalibrator {
	#factors = new Map<string, { factor: number; samples: number }>();

	#key(model: string | undefined, provider: string | undefined): string {
		return `${provider ?? "?"}\u0000${model ?? "?"}`;
	}

	factor(model: string | undefined, provider: string | undefined): number {
		return this.#factors.get(this.#key(model, provider))?.factor ?? 1;
	}

	observe(
		model: string | undefined,
		provider: string | undefined,
		calibratedEstimate: number,
		providerOutput: number,
	): void {
		if (!(calibratedEstimate >= 10) || !(providerOutput > 0)) return;
		const ratio = providerOutput / calibratedEstimate;
		if (!Number.isFinite(ratio)) return;
		const key = this.#key(model, provider);
		const prev = this.#factors.get(key);
		const base = prev?.factor ?? 1;
		const desired = Math.min(4, Math.max(0.25, ratio * base));
		if (!prev) {
			this.#factors.set(key, { factor: desired, samples: 1 });
			return;
		}
		this.#factors.set(key, {
			factor: prev.factor + (desired - prev.factor) * 0.25,
			samples: prev.samples + 1,
		});
	}

	reset(): void {
		this.#factors.clear();
	}
}

export interface Estimators {
	/** Applied to each streamed delta. */
	delta: TokenEstimator;
	/** Applied once to the full message content. */
	final: TokenEstimator;
	/** Name of the final estimator, for `/tps config`. */
	finalName: "tokenizer" | "chars/4";
}

export const CHAR_ESTIMATORS: Estimators = { delta: charsPer4, final: charsPer4, finalName: "chars/4" };

/**
 * Try omp's bundled native tokenizer (`Tokenizer` from `@oh-my-pi/pi-agent-core`).
 * It's an internal package, not part of the documented extension surface, so it
 * is loaded dynamically and any failure falls back to chars/4.
 */
export async function loadEstimators(mode: "auto" | "chars"): Promise<Estimators> {
	if (mode === "chars") return CHAR_ESTIMATORS;
	try {
		// Literal specifier on purpose: omp rewrites host-package imports only for string literals.
		const mod = (await import("@oh-my-pi/pi-agent-core")) as { Tokenizer?: new () => { countTokens(text: string): number } };
		if (typeof mod.Tokenizer !== "function") return CHAR_ESTIMATORS;
		const tokenizer = new mod.Tokenizer();
		const probe = tokenizer.countTokens("hello world, this is a probe");
		if (!Number.isFinite(probe) || probe <= 0) return CHAR_ESTIMATORS;
		const final: TokenEstimator = text => {
			if (!text) return 0;
			try {
				return tokenizer.countTokens(text);
			} catch {
				return charsPer4(text);
			}
		};
		return { delta: charsPer4, final, finalName: "tokenizer" };
	} catch {
		return CHAR_ESTIMATORS;
	}
}

interface ContentLike {
	type?: string;
	text?: unknown;
	thinking?: unknown;
	arguments?: unknown;
}

/** Concatenate the generated parts of an assistant message: text, thinking, tool-call args. */
export function generatedText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	let out = "";
	for (const block of content as ContentLike[]) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") out += block.text;
		else if (block.type === "thinking" && typeof block.thinking === "string") out += block.thinking;
		else if (block.type === "toolCall" && block.arguments !== undefined) {
			try {
				out += JSON.stringify(block.arguments);
			} catch {
				// unserializable args: skip
			}
		}
	}
	return out;
}
