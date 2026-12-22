/**
 * omp-speedometer: live TTFT / tok/s in omp's status bar.
 *
 * This file is the only one that talks to omp. Measurement lives in meter.ts and
 * tracker.ts, text in format.ts, so the math is testable without the TUI.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_CONFIG, normalizeConfig, PACKAGE_NAME, type SpeedConfig } from "./config";
import { CHAR_ESTIMATORS, type Estimators, loadEstimators } from "./estimate";
import { type Paint, type PaintColor, renderStatus } from "./format";
import { formatReport, History } from "./history";
import { computeInlineLayout, FALLBACK_DEFAULT_PRESET, type PresetDef } from "./placement";
import { SpeedTracker } from "./tracker";

const STATUS_KEY = "omp-speedometer";
/** Set to a file path to append one JSON line per event/result (troubleshooting; works in print mode too). */
const DEBUG_FILE = process.env.OMP_SPEEDOMETER_DEBUG;
const MESSAGE_TYPE = "omp-speedometer.report";

type Timer = unknown;

let settingsSource = "defaults";

/** Plugin settings, merged global + project, the way omp's own plugin loader does it. */
async function loadRawSettings(cwd: string): Promise<Record<string, unknown>> {
	try {
		// Internal module (not re-exported from the package root), so import it lazily and tolerate its absence.
		// Literal specifier on purpose: omp rewrites host-package imports only for string literals.
		const mod = (await import("@oh-my-pi/pi-coding-agent/extensibility/plugins/loader")) as {
			getPluginSettings?: (name: string, cwd: string) => Promise<Record<string, unknown>>;
		};
		if (typeof mod.getPluginSettings === "function") {
			settingsSource = "omp plugin loader";
			return await mod.getPluginSettings(PACKAGE_NAME, cwd);
		}
	} catch {
		// fall through to reading the lockfile directly
	}
	try {
		const root = process.env.PI_CONFIG_DIR || path.join(os.homedir(), ".omp");
		const lock = JSON.parse(await fs.readFile(path.join(root, "plugins", "omp-plugins.lock.json"), "utf8")) as {
			settings?: Record<string, Record<string, unknown>>;
		};
		settingsSource = "lockfile";
		return lock.settings?.[PACKAGE_NAME] ?? {};
	} catch {
		return {};
	}
}

interface SettingHandle {
	get(scope: unknown): unknown;
	override(scope: unknown, value: unknown): void;
	clearOverride(scope: unknown): void;
	isConfigured(scope: unknown): boolean;
}

/** Status-line settings we overrode (process-wide: omp settings are global). */
let placementOverrides: SettingHandle[] = [];

/**
 * Put the meter inside the status bar: runtime-only overrides that switch omp's
 * status line to "custom" with the current preset's segments plus `status`
 * after `cost`, and hide the separate hook-status row. Never persisted.
 */
export async function applyInlinePlacement(scope: unknown): Promise<string> {
	if (placementOverrides.length > 0) return "already applied";
	const reg = (await import("@oh-my-pi/pi-coding-agent/config/registry")) as {
		lookup?: (id: string) => SettingHandle | undefined;
	};
	if (typeof reg.lookup !== "function") return "settings registry unavailable";
	const h = (id: string) => reg.lookup!(id);
	const preset = h("statusLine.preset");
	const left = h("statusLine.leftSegments");
	const right = h("statusLine.rightSegments");
	const sep = h("statusLine.separator");
	const opts = h("statusLine.segmentOptions");
	const showHook = h("statusLine.showHookStatus");
	if (!preset || !left || !right || !sep || !opts || !showHook) return "status-line settings not found";

	const presetName = String(preset.get(scope) ?? "default");
	let presetDef: PresetDef = FALLBACK_DEFAULT_PRESET;
	if (presetName !== "custom") {
		// Internal module (moved out of pi-tui in omp 19.8). Never import any old pi-tui subpath:
		// omp refuses to load the whole extension if one is named, even in a guarded import.
		let loaded = false;
		try {
			const presets = (await import("@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets")) as {
				getPreset?: (name: string) => PresetDef;
			};
			if (typeof presets.getPreset === "function") {
				presetDef = presets.getPreset(presetName);
				loaded = true;
			}
		} catch {
			// fall back to the built-in copy of the default preset
		}
		if (!loaded && presetName !== "default") return `preset "${presetName}" unknown to fallback`;
	}
	const layout = computeInlineLayout(
		{
			preset: presetName,
			leftSegments: left.get(scope) as string[] | undefined,
			rightSegments: right.get(scope) as string[] | undefined,
			separator: sep.get(scope) as string | undefined,
			separatorConfigured: sep.isConfigured(scope),
			segmentOptions: opts.get(scope) as Record<string, Record<string, unknown>> | undefined,
		},
		presetDef,
	);
	if (!layout) return "status segment already configured by user";

	const applied: SettingHandle[] = [];
	const set = (handle: SettingHandle, value: unknown) => {
		handle.override(scope, value);
		applied.push(handle);
	};
	try {
		// Segments and options first, the preset switch last, so the bar changes once.
		set(left, layout.leftSegments);
		set(right, layout.rightSegments);
		if (layout.separator) set(sep, layout.separator);
		if (layout.segmentOptions) set(opts, layout.segmentOptions);
		set(showHook, false);
		if (presetName !== "custom") set(preset, "custom");
	} catch (err) {
		for (const handle of applied.reverse()) {
			try {
				handle.clearOverride(scope);
			} catch {
				// best effort
			}
		}
		throw err;
	}
	placementOverrides = applied;
	return "inline";
}

export function clearInlinePlacement(scope: unknown): void {
	for (const handle of placementOverrides.reverse()) {
		try {
			handle.clearOverride(scope);
		} catch {
			// best effort
		}
	}
	placementOverrides = [];
}

export default function speedometer(pi: ExtensionAPI): void {
	// All state lives in this closure: omp re-runs the factory for each (sub)session binding.
	let cfg: SpeedConfig = { ...DEFAULT_CONFIG };
	let estimators: Estimators = CHAR_ESTIMATORS;
	const history = new History(cfg.historySize);
	let ticker: Timer | null = null;
	let pendingRender: Timer | null = null;
	let lastRender = 0;
	let lastCtx: ExtensionContext | null = null;

	const tracker = new SpeedTracker({
		now: () => performance.now(),
		wallNow: () => Date.now(),
		config: () => cfg,
		estimators: () => estimators,
		onRecord: rec => {
			history.push(rec);
			debug("record", rec);
		},
	});

	function debug(kind: string, data?: unknown): void {
		if (!DEBUG_FILE) return;
		void fs
			.appendFile(DEBUG_FILE, `${JSON.stringify({ t: Math.round(performance.now()), kind, data })}\n`)
			.catch(() => {});
	}

	const log = (where: string, err: unknown) => {
		try {
			pi.logger?.warn?.(`omp-speedometer: ${where} failed`, { error: err instanceof Error ? err.message : String(err) });
		} catch {
			// nothing left to do
		}
	};

	/** Only the main agent's requests are measured; subagents and the advisor are ignored. */
	const isMain = (ctx: ExtensionContext | undefined): boolean => {
		const kind = (ctx as { agent?: { kind?: string } } | undefined)?.agent?.kind;
		return kind === undefined || kind === "main";
	};

	/**
	 * Wrap a handler: never throw into omp, never return a value (a value from
	 * before_provider_request would replace the request payload).
	 */
	const safe =
		<E>(where: string, fn: (event: E, ctx: ExtensionContext) => void) =>
		(event: E, ctx: ExtensionContext): undefined => {
			try {
				if (DEBUG_FILE && where !== "message_update") debug(where, { main: isMain(ctx), phase: tracker.phase });
				if (isMain(ctx)) fn(event, ctx);
			} catch (err) {
				log(where, err);
			}
			return undefined;
		};

	const setTimer = (ctx: ExtensionContext, fn: () => void, ms: number, repeat: boolean): Timer | null => {
		const guarded = () => {
			try {
				fn();
			} catch (err) {
				log("timer", err);
			}
		};
		const c = ctx as Partial<Pick<ExtensionContext, "setInterval" | "setTimeout">>;
		const managed = repeat ? c.setInterval : c.setTimeout;
		if (typeof managed === "function") return managed.call(ctx, guarded, ms);
		const t = repeat ? setInterval(guarded, ms) : setTimeout(guarded, ms);
		(t as { unref?: () => void }).unref?.();
		return t;
	};

	const clearTimer = (ctx: ExtensionContext | null, t: Timer | null) => {
		if (t === null) return;
		try {
			const c = ctx as Partial<Pick<ExtensionContext, "clearTimer">> | null;
			if (c && typeof c.clearTimer === "function") c.clearTimer(t as never);
			else {
				clearInterval(t as ReturnType<typeof setInterval>);
				clearTimeout(t as ReturnType<typeof setTimeout>);
			}
		} catch {
			// already cleared
		}
	};

	const render = (ctx: ExtensionContext) => {
		lastRender = performance.now();
		if (!ctx.hasUI) return;
		const theme = ctx.ui.theme;
		const paint: Paint = (color: PaintColor, text: string) => {
			try {
				return theme ? theme.fg(color, text) : text;
			} catch {
				return text;
			}
		};
		ctx.ui.setStatus(STATUS_KEY, renderStatus(tracker.view(), cfg, paint));
	};

	/** Throttled redraw: at most one per refreshMs; `force` for phase changes. */
	const requestRender = (ctx: ExtensionContext, force = false) => {
		lastCtx = ctx;
		const since = performance.now() - lastRender;
		if (force || since >= cfg.refreshMs) {
			if (pendingRender !== null) {
				clearTimer(ctx, pendingRender);
				pendingRender = null;
			}
			render(ctx);
			return;
		}
		if (pendingRender !== null) return;
		pendingRender = setTimer(
			ctx,
			() => {
				pendingRender = null;
				render(ctx);
			},
			cfg.refreshMs - since,
			false,
		);
	};

	/** Keep redrawing while time-dependent values (waiting time, decaying rate) change. */
	const syncTicker = (ctx: ExtensionContext) => {
		if (tracker.active && ticker === null && ctx.hasUI) {
			ticker = setTimer(
				ctx,
				() => {
					render(ctx);
					if (!tracker.active) {
						clearTimer(ctx, ticker);
						ticker = null;
					}
				},
				cfg.refreshMs,
				true,
			);
		} else if (!tracker.active && ticker !== null) {
			clearTimer(ctx, ticker);
			ticker = null;
		}
	};

	const resetAll = (ctx: ExtensionContext) => {
		clearTimer(ctx, ticker);
		clearTimer(ctx, pendingRender);
		ticker = null;
		pendingRender = null;
		tracker.reset();
		history.clear();
		if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
	};

	let placementState = "row";
	const syncPlacement = async (ctx: ExtensionContext): Promise<void> => {
		if (ctx.mode !== "tui" || !ctx.hasUI) return;
		const scope = (pi as unknown as { pi?: { settings?: unknown } }).pi?.settings;
		if (!scope) {
			placementState = "row (no settings scope)";
			return;
		}
		try {
			if (cfg.placement === "inline") {
				const result = await applyInlinePlacement(scope);
				placementState = result === "inline" || result === "already applied" ? "inline" : `row (${result})`;
			} else {
				clearInlinePlacement(scope);
				placementState = "row";
			}
		} catch (err) {
			placementState = "row (override failed)";
			log("placement", err);
		}
	};

	const reloadConfig = async (ctx: ExtensionContext): Promise<void> => {
		try {
			cfg = normalizeConfig(await loadRawSettings(ctx.cwd));
			history.setCap(cfg.historySize);
			await syncPlacement(ctx);
			estimators = await loadEstimators(cfg.estimator);
			debug("config", { cfg, finalEstimator: estimators.finalName, settingsSource, placementState });
		} catch (err) {
			log("config", err);
		}
	};

	type AnyMsg = {
		role?: string;
		model?: string;
		provider?: string;
		timestamp?: number;
		stopReason?: string;
		usage?: { output?: number; reasoningTokens?: number };
		content?: unknown;
	};
	const ref = (m: AnyMsg) => ({ model: m.model, provider: m.provider, timestamp: m.timestamp });

	// ── session lifecycle ────────────────────────────────────────────────
	pi.on(
		"session_start",
		safe("session_start", (_e, ctx) => {
			resetAll(ctx);
			void reloadConfig(ctx);
		}),
	);
	pi.on(
		"session_switch",
		safe("session_switch", (_e, ctx) => resetAll(ctx)),
	);
	pi.on(
		"session_shutdown",
		safe("session_shutdown", (_e, ctx) => {
			clearTimer(ctx, ticker);
			clearTimer(ctx, pendingRender);
			ticker = null;
			pendingRender = null;
		}),
	);

	// ── request lifecycle ────────────────────────────────────────────────
	pi.on(
		"before_provider_request",
		safe("before_provider_request", (_e, ctx) => {
			let active = true;
			try {
				active = !ctx.isIdle();
			} catch {
				// assume a real request
			}
			const model = ctx.model as { id?: string; provider?: string } | undefined;
			tracker.providerRequest({ model: model?.id, provider: model?.provider }, active);
			if (active) {
				requestRender(ctx, true);
				syncTicker(ctx);
			}
		}),
	);

	pi.on(
		"message_start",
		safe<{ message: AnyMsg }>("message_start", (e, ctx) => {
			if (e.message?.role !== "assistant") return;
			tracker.assistantStart(ref(e.message));
			requestRender(ctx, true);
			syncTicker(ctx);
		}),
	);

	pi.on(
		"message_update",
		safe<{ message: AnyMsg; assistantMessageEvent: { type: string; delta?: string } }>("message_update", (e, ctx) => {
			if (e.message?.role !== "assistant") return;
			const ev = e.assistantMessageEvent;
			if (!ev) return;
			const hadFirst = tracker.hasFirstToken;
			switch (ev.type) {
				case "start": // provider retried inside the same message: new attempt
					tracker.assistantStart(ref(e.message));
					requestRender(ctx, true);
					return;
				case "text_delta":
					tracker.delta("text", ev.delta ?? "", ref(e.message));
					break;
				case "thinking_delta":
					tracker.delta("thinking", ev.delta ?? "", ref(e.message));
					break;
				case "toolcall_delta":
					tracker.delta("toolcall", ev.delta ?? "", ref(e.message));
					break;
				default:
					return;
			}
			requestRender(ctx, !hadFirst); // force the redraw that reveals TTFT
			syncTicker(ctx);
		}),
	);

	pi.on(
		"message_end",
		safe<{ message: AnyMsg }>("message_end", (e, ctx) => {
			if (e.message?.role !== "assistant") return;
			const m = e.message as AnyMsg & { ttft?: number; duration?: number };
			debug("assistant_end", { providerTtft: m.ttft, duration: m.duration, usage: m.usage, stopReason: m.stopReason });
			tracker.assistantEnd({ ...ref(e.message), stopReason: e.message.stopReason, usage: e.message.usage, content: e.message.content });
			// omp delivers message_update to extensions through an async queue but
			// message_end directly, so a few deltas may still be in flight. Finalize on
			// the next macrotask so they are counted.
			setTimer(
				ctx,
				() => {
					tracker.finalizePending();
					requestRender(ctx, true);
					syncTicker(ctx);
				},
				0,
				false,
			);
		}),
	);

	pi.on(
		"agent_start",
		safe("agent_start", () => tracker.agentStart()),
	);

	pi.on(
		"agent_end",
		safe("agent_end", (_e, ctx) => {
			tracker.agentEnd();
			debug("round_view", tracker.view());
			requestRender(ctx, true);
			syncTicker(ctx);
		}),
	);

	// ── /tps ─────────────────────────────────────────────────────────────
	const show = (ctx: ExtensionContext, body: string) => {
		try {
			pi.sendMessage({
				customType: MESSAGE_TYPE,
				content: body,
				display: true,
				excludeFromContext: true,
			} as Parameters<ExtensionAPI["sendMessage"]>[0]);
		} catch (err) {
			log("/tps", err);
			if (ctx.hasUI) ctx.ui.notify(body.split("\n")[0] ?? "", "info");
		}
	};

	pi.registerCommand("tps", {
		description: "LLM speed history: /tps [N] | /tps config | /tps reload | /tps clear",
		getArgumentCompletions: prefix =>
			["config", "reload", "clear", "10", "50"]
				.filter(s => s.startsWith(prefix))
				.map(s => ({ value: s, label: s })),
		handler: async (args, ctx) => {
			try {
				const arg = args.trim().toLowerCase();
				if (arg === "clear") {
					history.clear();
					ctx.ui.notify("omp-speedometer: history cleared", "info");
					return;
				}
				if (arg === "reload") {
					await reloadConfig(ctx);
					if (lastCtx) requestRender(lastCtx, true);
					ctx.ui.notify("omp-speedometer: settings reloaded", "info");
					return;
				}
				if (arg === "config") {
					const lines = Object.entries(cfg).map(([k, v]) => `${k.padEnd(16)} ${String(v)}`);
					lines.push(`${"final estimator".padEnd(16)} ${estimators.finalName}`);
					lines.push(`${"placement now".padEnd(16)} ${placementState}`);
					lines.push(`${"settings from".padEnd(16)} ${settingsSource}`);
					show(ctx, `**omp-speedometer settings**\n\n\`\`\`\n${lines.join("\n")}\n\`\`\``);
					return;
				}
				const n = arg === "" ? 10 : Number.parseInt(arg, 10);
				if (!Number.isFinite(n) || n <= 0) {
					ctx.ui.notify("usage: /tps [N] | /tps config | /tps reload | /tps clear", "warning");
					return;
				}
				const records = history.last(n);
				const body = records.length === 0 ? formatReport(records) : `\`\`\`\n${formatReport(records)}\n\`\`\``;
				show(ctx, `**omp-speedometer: last ${records.length} response${records.length === 1 ? "" : "s"}**\n\n${body}`);
			} catch (err) {
				log("/tps", err);
			}
		},
	});
}
