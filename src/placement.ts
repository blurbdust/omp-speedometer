/**
 * Inline placement: omp has no API for extensions to add native status-line
 * segments, but it does have a built-in `status` segment that renders every
 * extension's `ctx.ui.setStatus` text. This module computes a status-line
 * layout equal to the user's current one with `status` inserted after `cost`
 * (i.e. just left of the context gauge). index.ts applies it as in-memory
 * runtime setting overrides, which omp never persists.
 */

export interface PresetDef {
	leftSegments: string[];
	rightSegments: string[];
	separator?: string;
	segmentOptions?: Record<string, Record<string, unknown>>;
}

/** omp v19 "default" preset, used only if omp's preset table can't be imported. */
export const FALLBACK_DEFAULT_PRESET: PresetDef = {
	leftSegments: ["pi", "vim", "model", "mode", "collab", "stream", "path", "git", "pr", "context_pct", "cost"],
	rightSegments: ["session_name"],
	separator: "powerline-thin",
	segmentOptions: {
		model: { showThinkingLevel: true },
		path: { abbreviate: true, maxLength: 40, stripWorkPrefix: true },
		git: { showBranch: true, showStaged: true, showUnstaged: true, showUntracked: true },
	},
};

export interface CurrentStatusLine {
	preset: string;
	/** The user's custom segments (used only when preset is "custom"). */
	leftSegments?: string[];
	rightSegments?: string[];
	separator?: string;
	separatorConfigured: boolean;
	segmentOptions?: Record<string, Record<string, unknown>>;
}

export interface InlineLayout {
	leftSegments: string[];
	rightSegments: string[];
	/** Only set when the preset's separator must be carried over. */
	separator?: string;
	segmentOptions?: Record<string, Record<string, unknown>>;
}

/** Insert `status` after `cost`, else at the end of the left group (next to the gauge). */
export function insertStatusSegment(left: readonly string[]): string[] {
	const i = left.indexOf("cost");
	if (i === -1) return [...left, "status"];
	return [...left.slice(0, i + 1), "status", ...left.slice(i + 1)];
}

/**
 * Layout to apply, or null when nothing should change (the user already placed
 * the `status` segment themselves).
 */
export function computeInlineLayout(cur: CurrentStatusLine, presetDef: PresetDef): InlineLayout | null {
	const custom = cur.preset === "custom";
	const left = custom ? (cur.leftSegments ?? presetDef.leftSegments) : presetDef.leftSegments;
	const right = custom ? (cur.rightSegments ?? presetDef.rightSegments) : presetDef.rightSegments;
	if (left.includes("status") || right.includes("status")) return null;
	const layout: InlineLayout = { leftSegments: insertStatusSegment(left), rightSegments: [...right] };
	if (!custom) {
		// Switching to "custom" drops the preset's own separator and segment options; carry them over.
		if (!cur.separatorConfigured && presetDef.separator) layout.separator = presetDef.separator;
		const merged: Record<string, Record<string, unknown>> = {};
		for (const [seg, opts] of Object.entries(presetDef.segmentOptions ?? {})) merged[seg] = { ...opts };
		for (const [seg, opts] of Object.entries(cur.segmentOptions ?? {})) merged[seg] = { ...merged[seg], ...opts };
		layout.segmentOptions = merged;
	}
	return layout;
}
