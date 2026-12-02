import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type SessionEntry,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** ~4 chars per token, the classic heuristic pi itself uses for estimates. */
const CHARS_PER_TOKEN = 4;
const estTokens = (text: string | undefined | null): number =>
	text ? Math.max(1, Math.round(text.length / CHARS_PER_TOKEN)) : 0;

function tokensOfContent(content: unknown): number {
	if (typeof content === "string") return estTokens(content);
	if (Array.isArray(content)) {
		let t = 0;
		for (const part of content) {
			if (part && typeof part === "object") {
				const p = part as Record<string, unknown>;
				if (typeof p.text === "string") t += estTokens(p.text);
				else if (p.type === "image") t += 100; // rough image cost
			} else if (typeof part === "string") {
				t += estTokens(part);
			}
		}
		return t;
	}
	return 0;
}

interface Section {
	label: string;
	tokens: number;
}

interface MessageRow {
	tag: "you" | "ai" | "out" | "err";
	desc: string;
	tokens: number;
}

interface ContextBreakdown {
	tokens: number | null; // total in window (usage), null = unknown
	contextWindow: number | null;
	sections: Section[];
	messages: MessageRow[];
	estimateTokens: number; // sum of all sections (our estimate)
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((p: any) => (p && typeof p.text === "string" ? p.text : ""))
			.join(" ");
	}
	return "";
}

function firstLine(text: string, max = 60): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

function rowForMessage(entry: SessionEntry): MessageRow | undefined {
	if (entry.type !== "message") return undefined;
	const m = entry.message as Record<string, any>;
	switch (m.role) {
		case "user":
			return { tag: "you", desc: firstLine(contentText(m.content), 72) || "(empty)", tokens: 0 };
		case "assistant": {
			const toolCalls = Array.isArray(m.content)
				? m.content.filter((c: any) => c?.type === "toolCall")
				: [];
			const hasText = Array.isArray(m.content)
				? m.content.some((c: any) => c?.type === "text")
				: typeof m.content === "string";
			if (toolCalls.length && !hasText) {
				const names = toolCalls.map((c: any) => c.name ?? "?");
				return { tag: "ai", desc: `tools: ${names.join(", ").slice(0, 72)}`, tokens: 0 };
			}
			if (toolCalls.length) {
				return {
					tag: "ai",
					desc: `reply + ${toolCalls.length} tool call${toolCalls.length > 1 ? "s" : ""} (${toolCalls.map((c: any) => c.name ?? "?").join(", ").slice(0, 60)})`,
					tokens: 0,
				};
			}
			return { tag: "ai", desc: firstLine(contentText(m.content), 72) || "reply", tokens: 0 };
		}
		case "toolResult": {
			const name = m.toolName ?? "tool";
			const detail = firstLine(contentText(m.content), 52);
			return {
				tag: m.isError === true ? "err" : "out",
				desc: `${name}${detail ? " - " + detail : ""}`,
				tokens: 0,
			};
		}
		default:
			return { tag: "ai", desc: `message (${m.role})`, tokens: 0 };
	}
}

function buildBreakdown(ctx: ExtensionCommandContext): ContextBreakdown {
	const usage = ctx.getContextUsage();
	const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? null;
	const totalTokens = usage?.tokens ?? null;

	const sections: Section[] = [];

	// --- System prompt (from the base prompt inputs, when available) ---
	let sysPromptTokens = 0;
	try {
		const opts = ctx.getSystemPromptOptions?.();
		if (opts) {
			if (opts.customPrompt) sysPromptTokens += estTokens(opts.customPrompt);
			if (opts.appendSystemPrompt) sysPromptTokens += estTokens(opts.appendSystemPrompt);
			for (const text of Object.values(opts.sections ?? {})) sysPromptTokens += estTokens(text);
			for (const [name, snippet] of Object.entries(opts.toolSnippets ?? {})) {
				sysPromptTokens += estTokens(`${name} ${snippet}`);
			}
			for (const bullets of Object.values(opts.toolGuidelines ?? {})) {
				for (const b of bullets) sysPromptTokens += estTokens(b);
			}
			for (const g of opts.promptGuidelines ?? []) sysPromptTokens += estTokens(g);
			if (sysPromptTokens > 0) {
				sections.push({ label: "system prompt", tokens: sysPromptTokens });
			}
		}
	} catch {
		// getSystemPromptOptions is command-context only; ignore if unavailable
	}

	// --- Skills & context files ---
	try {
		const opts = ctx.getSystemPromptOptions?.();
		if (opts?.skills?.length) {
			let t = 0;
			for (const s of opts.skills) {
				const sk = s as unknown as Record<string, unknown>;
				t +=
					estTokens(typeof sk.name === "string" ? sk.name : "") +
					estTokens(typeof sk.description === "string" ? sk.description : "");
			}
			sections.push({ label: `skills (${opts.skills.length})`, tokens: t });
		}
		if (opts?.contextFiles?.length) {
			let t = 0;
			for (const f of opts.contextFiles) t += estTokens(f.content);
			sections.push({
				label: `context files (${opts.contextFiles.length})`,
				tokens: t,
			});
		}
	} catch {
		// ignore
	}

	// --- Conversation (active branch, compaction applied) ---
	const messages: MessageRow[] = [];
	let messageTokens = 0;
	let compactionTokens = 0;
	let compactionCount = 0;
	let compactionSaved: number | undefined;

	let entries: SessionEntry[] = [];
	try {
		entries = ctx.sessionManager.buildContextEntries();
	} catch {
		try {
			entries = ctx.sessionManager.getBranch();
		} catch {
			entries = [];
		}
	}

	for (const entry of entries) {
		if (entry.type === "compaction") {
			compactionCount++;
			const sm = entry.systemMessage as unknown as { content?: string } | undefined;
			compactionTokens += estTokens(entry.summary) + estTokens(sm?.content ?? "");
			compactionSaved = entry.tokensBefore;
			continue;
		}
		if (entry.type !== "message") continue;
		const m = entry.message as Record<string, any>;
		let tokens = 0;
		switch (m.role) {
			case "user":
			case "toolResult":
				tokens = tokensOfContent(m.content);
				break;
			case "assistant": {
				if (Array.isArray(m.content)) {
					for (const c of m.content) {
						if (c?.type === "text") tokens += estTokens(c.text);
						else if (c?.type === "thinking") tokens += estTokens(c.thinking);
						else if (c?.type === "toolCall") {
							try {
								tokens += estTokens(JSON.stringify(c.arguments ?? c.input ?? {}));
							} catch {
								tokens += 10;
							}
						}
					}
				} else if (typeof m.content === "string") {
					tokens = estTokens(m.content);
				}
				break;
			}
			default:
				tokens = tokensOfContent(m.content);
		}
		tokens = Math.max(tokens, 1);
		messageTokens += tokens;
		const row = rowForMessage(entry);
		if (row) {
			row.tokens = tokens;
			messages.push(row);
		}
	}

	sections.push({ label: "conversation", tokens: messageTokens });
	if (compactionCount > 0) {
		sections.push({ label: `compaction x${compactionCount}`, tokens: compactionTokens });
	}

	const estimateTokens = sections.reduce((a, s) => a + s.tokens, 0);
	return {
		tokens: totalTokens,
		contextWindow,
		sections,
		messages,
		estimateTokens,
	};
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

function pickColor(pct: number): "success" | "warning" | "error" {
	if (pct >= 85) return "error";
	if (pct >= 60) return "warning";
	return "success";
}

type BarColor = "success" | "warning" | "error" | "accent" | "muted";

function pad(label: string, width: number): string {
	const w = visibleWidth(label);
	return w >= width ? truncateToWidth(label, width) : label + " ".repeat(width - w);
}

/** One line:  label  [bar]  value   — fits exactly `width` visible columns. */
function meterRow(
	label: string,
	ratio: number,
	value: string,
	color: BarColor,
	width: number,
	theme: Theme,
): string {
	const barW = Math.max(
		8,
		Math.min(24, width - visibleWidth(label) - visibleWidth(value) - 6),
	);
	const filled = Math.round(Math.max(0, Math.min(1, ratio)) * barW);
	const bar = theme.fg(color, "█".repeat(filled)) + theme.fg("dim", "░".repeat(barW - filled));
	const gap = Math.max(
		1,
		Math.floor((width - visibleWidth(label) - barW - visibleWidth(value)) / 2),
	);
	const l = color === "muted" ? theme.fg("muted", label) : theme.fg(color, label);
	const v = color === "muted" ? theme.fg("muted", value) : theme.fg(color, value);
	return `${l}${" ".repeat(Math.max(1, gap))}${bar}${" ".repeat(Math.max(1, gap))}${v}`;
}

const TAG_STYLE: Record<MessageRow["tag"], { label: string; color: BarColor }> = {
	you: { label: "you", color: "accent" },
	ai: { label: "ai ", color: "success" },
	out: { label: "out", color: "muted" },
	err: { label: "ERR", color: "error" },
};

function renderMessageRow(
	m: MessageRow,
	maxTokens: number,
	width: number,
	theme: Theme,
): string {
	const t = TAG_STYLE[m.tag];
	const value = fmtTokens(m.tokens);
	const barW = Math.max(6, Math.min(14, width - 2 - 4 - visibleWidth(value) - 2 - 2));
	const descW = Math.max(12, width - 2 - 4 - visibleWidth(value) - barW - 4);
	const ratio = maxTokens > 0 ? m.tokens / maxTokens : 0;
	const barColor: BarColor =
		m.tag === "err" ? "error" : ratio > 0.66 ? "warning" : m.tag === "out" ? "muted" : "success";
	const filled = Math.round(ratio * barW);
	const bar = theme.fg(barColor, "█".repeat(filled)) + theme.fg("dim", "░".repeat(barW - filled));
	const desc =
		m.tag === "err" ? theme.fg("error", pad(m.desc, descW)) : theme.fg("muted", pad(m.desc, descW));
	const val = theme.fg(barColor, value);
	const tag = theme.fg(t.color, t.label);
	return `  ${tag} ${desc} ${bar} ${val}`;
}

function renderScreen(
	b: ContextBreakdown,
	theme: Theme,
	width: number,
	maxLines: number,
	scroll: number,
): string[] {
	width = Math.max(56, width);
	maxLines = Math.max(10, maxLines);

	const win = b.contextWindow;
	const shownTokens = b.tokens ?? b.estimateTokens;
	const lines: string[] = [];

	// --- Header (always visible) ---
	lines.push(
		theme.bold(" context") +
			(b.tokens == null ? theme.fg("dim", "  ~estimated") : "") +
			theme.fg("dim", "  " + (b.contextWindow ? `window ${fmtTokens(b.contextWindow)}` : "")),
	);
	lines.push("");

	if (win && shownTokens != null) {
		const pct = Math.min(100, (shownTokens / win) * 100);
		const color = pickColor(pct);
		lines.push(
			meterRow(
				"total",
				shownTokens! / win,
				`${fmtTokens(shownTokens ?? 0)} / ${fmtTokens(win)}  ${pct.toFixed(0)}%`,
				color,
				width - 2,
				theme,
			),
		);
	} else if (shownTokens != null) {
		lines.push(meterRow("total", 0, `~${fmtTokens(shownTokens)} (no window info)`, "muted", width - 2, theme));
	} else {
		lines.push(theme.fg("muted", "  no usage data yet"));
	}
	lines.push("");

	// --- Section breakdown ---
	const normBase = win ?? (b.estimateTokens || 1);
	lines.push(theme.fg("dim", "  breakdown (share of window)"));
	for (const s of b.sections) {
		const pct = s.tokens / normBase;
		const color: BarColor =
			pct >= 0.4 ? pickColor(pct * 100) : pct >= 0.05 ? "accent" : "muted";
		const value = win
			? `${fmtTokens(s.tokens)}  ${(pct * 100).toFixed(pct * 100 < 10 ? 1 : 0)}%`
			: `~${fmtTokens(s.tokens)}`;
		lines.push(`  ${meterRow(s.label, pct, value, color, width - 4, theme)}`);
	}
	lines.push("");

	// --- Messages (scrollable, biggest first) ---
	const sorted = [...b.messages].sort((a, c) => c.tokens - a.tokens);
	const maxTokens = sorted.length ? Math.max(...sorted.map((m) => m.tokens)) : 1;

	const fixedSoFar = lines.length;
	const footerReserve = 2;
	const listH = Math.max(2, maxLines - fixedSoFar - footerReserve - (sorted.length ? 1 : 0));
	const scrollMax = Math.max(0, sorted.length - listH);
	const off = Math.min(scroll, scrollMax);

	if (sorted.length) {
		lines.push(theme.fg("dim", `  messages - top consumers of ${fmtTokens(b.messages.reduce((a, m) => a + m.tokens, 0))}`));
	}
	for (const m of sorted.slice(off, off + listH)) {
		lines.push(renderMessageRow(m, maxTokens, width, theme));
	}
	if (sorted.length && scrollMax > 0) {
		lines.push(theme.fg("dim", `  (${off + 1}-${off + listH} of ${sorted.length})`));
	} else if (sorted.length) {
		lines.push(theme.fg("dim", `  (${sorted.length} total)`));
	}

	// Pad to a stable height so the view doesn't jump between renders
	while (lines.length < maxLines - 1) lines.push("");
	lines.push(theme.fg("dim", "  j/k or arrows: scroll   g/G: top/bottom   q or esc: close"));
	return lines.slice(0, maxLines);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("context", {
		description: "Graphical view of context window usage and what fills it",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				// Non-TUI fallback: print a compact text summary
				const b = buildBreakdown(ctx);
				const win = b.contextWindow ?? 0;
				const shown = b.tokens ?? b.estimateTokens;
				const text = [
					`context: ${shown != null ? fmtTokens(shown) : "?"}${b.tokens == null ? " (est)" : ""}/${win ? fmtTokens(win) : "?"}`,
					...b.sections.map((s) => `  ${s.label}: ~${fmtTokens(s.tokens)}`),
				].join("\n");
				ctx.ui.notify(text, "info");
				return;
			}

			const b = buildBreakdown(ctx);

			await ctx.ui.custom<string | null>(
				(tui: TUI, theme: Theme, keybindings: KeybindingsManager, done) => {
					let scroll = 0;
					let cachedWidth: number | undefined;
					let cachedLines: string[] | undefined;

					const terminal = (tui as unknown as { terminal?: { rows?: number } }).terminal;
					const maxLines = () => Math.max(10, (terminal?.rows ?? 24) - 2);

					const invalidate = () => {
						cachedWidth = undefined;
						cachedLines = undefined;
					};

					const component: Component = {
						render(width: number) {
							if (cachedLines && cachedWidth === width) return cachedLines;
							cachedWidth = width;
							cachedLines = renderScreen(b, theme, width, maxLines(), scroll);
							return cachedLines;
						},
						handleInput(data: string) {
							// Close
							if (
								keybindings.matches(data, "tui.select.confirm") ||
								keybindings.matches(data, "tui.select.cancel") ||
								matchesKey(data, "q") ||
								matchesKey(data, "Q") ||
								matchesKey(data, "enter") ||
								matchesKey(data, "escape")
							) {
								done(null);
								return;
							}
							// Scroll
							let changed = false;
							if (keybindings.matches(data, "tui.select.up") || matchesKey(data, "k")) {
								scroll = Math.max(0, scroll - 3);
								changed = true;
							} else if (keybindings.matches(data, "tui.select.down") || matchesKey(data, "j")) {
								scroll += 3;
								changed = true;
							} else if (keybindings.matches(data, "tui.select.page")) {
								scroll += maxLines() - 2;
								changed = true;
							} else if (matchesKey(data, "g") || data === "\x1b[H") {
								scroll = 0;
								changed = true;
							} else if (matchesKey(data, "G") || data === "\x1b[F") {
								scroll = 100_000;
								changed = true;
							}
							if (changed) {
								invalidate();
								tui.requestRender();
							}
						},
						invalidate,
					};
					return component;
				},
			);
		},
	});
}
