import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type {
	Component,
	KeybindingsManager,
	TUI,
} from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";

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
	label: string;
	tokens: number;
	error?: boolean;
}

interface ContextBreakdown {
	tokens: number | null; // total in window (usage), null = unknown
	contextWindow: number | null;
	sections: Section[];
	messages: MessageRow[];
	messageTokens: number;
	estimateTokens: number; // sum of all sections (our estimate)
}

function labelForMessage(entry: SessionEntry): string | undefined {
	if (entry.type !== "message") return undefined;
	const m = entry.message as Record<string, any>;
	switch (m.role) {
		case "user":
			return `you ▸ ${firstLine(contentText(m.content), 56)}`;
		case "assistant": {
			const toolCalls = Array.isArray(m.content)
				? m.content.filter((c: any) => c?.type === "toolCall")
				: [];
			const textLen = tokensOfContent(
				(Array.isArray(m.content)
					? m.content.filter((c: any) => c?.type === "text")
					: m.content) as string | undefined,
			);
			if (toolCalls.length && textLen === 0) {
				const names = toolCalls.map((c: any) => c.name ?? "?");
				return `ai ▸ tool: ${names.join(", ").slice(0, 56)}`;
			}
			if (toolCalls.length) {
				return `ai ▸ reply + ${toolCalls.length} tool call${toolCalls.length > 1 ? "s" : ""}`;
			}
			return `ai ▸ ${firstLine(contentText(m.content), 56) || "reply"}`;
		}
		case "toolResult": {
			const name = m.toolName ?? "tool";
			const detail = firstLine(contentText(m.content), 30);
			return `↳ ${name}${detail ? ` ▸ ${detail}` : ""}${m.isError ? "  [error]" : ""}`;
		}
		default:
			return `${m.role} ▸ message`;
	}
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
				t += estTokens(typeof sk.name === "string" ? sk.name : "") +
					estTokens(typeof sk.description === "string" ? sk.description : "") +
					estTokens(typeof sk.content === "string" ? sk.content : "");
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
				}
				break;
			}
			default:
				tokens = tokensOfContent(m.content);
		}
		tokens = Math.max(tokens, 1);
		messageTokens += tokens;
		messages.push({
			label: labelForMessage(entry) ?? "message",
			tokens,
			error: m.role === "toolResult" && m.isError === true,
		});
	}

	sections.push({ label: "conversation", tokens: messageTokens });
	if (compactionCount > 0) {
		const label =
			compactionSaved != null
				? `compaction ×${compactionCount} (saved ~${fmtTokens(compactionSaved)})`
				: `compaction ×${compactionCount}`;
		sections.push({ label, tokens: compactionTokens });
	}

	const estimateTokens = sections.reduce((a, s) => a + s.tokens, 0);
	return {
		tokens: totalTokens,
		contextWindow,
		sections,
		messages,
		messageTokens,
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

const BAR_WIDTH = 24;

function bar(ratio: number, color: "success" | "warning" | "error", theme: Theme): string {
	const filled = Math.round(Math.max(0, Math.min(1, ratio)) * BAR_WIDTH);
	return (
		theme.fg(color, "█".repeat(filled)) +
		theme.fg("dim", "░".repeat(BAR_WIDTH - filled))
	);
}

function padOrTrunc(label: string, width: number): string {
	return visibleWidth(label) >= width ? truncateToWidth(label, width) : label + " ".repeat(width - visibleWidth(label));
}

function renderScreen(b: ContextBreakdown, theme: Theme, width: number): string[] {
	const lines: string[] = [];
	const win = b.contextWindow;
	const shownTokens = b.tokens ?? b.estimateTokens;

	// Header
	lines.push(theme.bold(` Context`));
	lines.push("");

	// Total line
	if (win && shownTokens != null) {
		const pct = Math.min(100, (shownTokens / win) * 100);
		const color = pickColor(pct);
		const est = b.tokens == null ? theme.fg("dim", " (est)") : "";
		lines.push(
			` ${theme.fg("muted", "window ")}${fmtTokens(shownTokens ?? 0)} / ${fmtTokens(win)}` +
				`${theme.fg("muted", "  ")}${theme.fg(color, pct.toFixed(0) + "%")}${est}`,
		);
		lines.push(` ${bar(shownTokens! / win, color, theme)}`);
		if (b.tokens == null) {
			lines.push(` ${theme.fg("dim", "no provider usage yet - showing estimate")}`);
		}
	} else if (shownTokens != null) {
		lines.push(` ${theme.fg("muted", "usage ")}~${fmtTokens(shownTokens)} tokens (estimated)`);
	} else {
		lines.push(theme.fg("muted", " no usage data yet"));
	}
	lines.push("");

	// Breakdown: normalize against window when known
	const normBase = win ?? (b.estimateTokens || 1);
	const maxSecLabel = Math.min(34, Math.max(14, width - 24));
	let biggest = b.sections.reduce((a, s) => (s.tokens > (a?.tokens ?? 0) ? s : a), undefined as Section | undefined);

	for (const s of b.sections) {
		const pct = s.tokens / normBase;
		const color = s === biggest && biggest ? pickColor(pct * 100) : "muted";
		const label = s === biggest ? theme.fg(color, s.label) : theme.fg("muted", s.label);
		const value =
			theme.fg(color, fmtTokens(s.tokens) + (win ? ` (${(pct * 100).toFixed(1)}%)` : " (est)"));
		lines.push(` ${padOrTrunc(label, maxSecLabel)}${value}`);
		if (s.tokens > 0 && s.label === "conversation" && b.messages.length) {
			// Per-message bars, scaled to the conversation's own total
			const scaleMax = Math.max(...b.messages.map((m) => m.tokens), 1);
			const mw = Math.min(16, Math.max(8, width - maxSecLabel - 22));
			for (const m of b.messages) {
				const r = m.tokens / scaleMax;
				const mcolor = m.error ? "error" : r > 0.66 ? "warning" : "success";
				const mlabel = m.error ? theme.fg("error", m.label) : theme.fg("muted", m.label);
				const mbar = bar(r, mcolor, theme);
				const mval = theme.fg(mcolor, ` ${fmtTokens(m.tokens)}`);
				lines.push(`  ${padOrTrunc(mlabel, maxSecLabel - 1)}${mbar}${mval}`);
			}
		}
	}

	lines.push("");
	lines.push(theme.fg("dim", " tokens estimated at ~4 chars/token; per-message bars scaled to conversation"));
	return lines;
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

			const result = await ctx.ui.custom<string | null>(
				(tui: TUI, theme: Theme, keybindings: KeybindingsManager, done) => {
					let current = renderScreen(b, theme, initialWidth());
					const component: Component = {
						render(width: number) {
							const next = renderScreen(b, theme, Math.max(40, width));
							if (next.join("\n") !== current.join("\n")) current = next;
							return current;
						},
						invalidate() {},
						handleInput(data: string) {
							if (
								keybindings.matches(data, "tui.select.confirm") ||
								data === "q" ||
								data === " " ||
								data === "\r" ||
								data === "\n" ||
								data === "\x1b"
							) {
								done(null);
							}
						},
					};
					return component;
				},
			);
		},
	});
}

/** Best-effort initial width for first paint; render() re-renders with the real width. */
function initialWidth(): number {
	return process.stdout.columns && process.stdout.columns > 20 ? process.stdout.columns : 100;
}
