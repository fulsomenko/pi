import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Assistant reasoning blocks (reasoning_content / reasoning_details) are
// replayed with EVERY request. llama-server's Qwen4 template defaults
// preserve_thinking=true, so long sessions accumulate hundreds of KB of past
// thinking -- and the model imitates that verbose style regardless of the
// /thinking level. Measured 2026-12-13 via scribe captures: turns sent with
// reasoning_effort="low" still produced 6-21K chars of thinking because the
// context carried ~567K chars of prior high-effort reasoning.
//
// This extension adds a client-side "preserve thinking" toggle: when OFF,
// reasoning fields are stripped from assistant messages in the wire payload
// before the request goes out. Provider-agnostic (no chat_template_kwargs
// dependency, so it also covers the Ollama provider), and pi's own
// transcript/compaction are untouched -- only what's sent on the wire changes.
//
// Toggle: /preserve [on|off]  or  alt+t. The state is persisted per session
// via pi.appendEntry, so it survives session resume.

const REASONING_FIELDS = [
  "reasoning_content",
  "reasoning",
  "reasoning_text",
  "reasoning_details",
] as const;

type WireMessage = Record<string, unknown>;

export default function (pi: ExtensionAPI) {
  // ON = preserve past thinking (pi's default wire behavior).
  let enabled = true;
  let lastStrippedChars = 0;

  const notify = (ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1], source: string) => {
    const detail = enabled
      ? ""
      : ` -- last request stripped ${lastStrippedChars.toLocaleString("en-US")} chars of reasoning`;
    ctx.ui.notify(`preserve-thinking: ${enabled ? "ON" : "OFF"} (${source})${detail}`, "info");
  };

  const setEnabled = (next: boolean, ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1], source: string) => {
    enabled = next;
    try {
      pi.appendEntry("preserve-thinking", { enabled });
    } catch {
      // No session (print/json mode) -- state still applies for this process.
    }
    notify(ctx, source);
  };

  pi.on("session_start", (_event, ctx) => {
    // Restore the last toggle for resumed sessions.
    try {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom" && entry.customType === "preserve-thinking") {
          enabled = (entry.data as { enabled?: boolean } | undefined)?.enabled !== false;
        }
      }
    } catch {
      // Non-interactive contexts may lack a session manager; keep the default.
    }
  });

  pi.registerCommand("preserve", {
    description: "Toggle preserving past thinking in context: /preserve [on|off]",
    handler: async (args, ctx) => {
      const arg = (args || "").trim().toLowerCase();
      if (arg === "on") setEnabled(true, ctx, "/preserve on");
      else if (arg === "off") setEnabled(false, ctx, "/preserve off");
      else setEnabled(!enabled, ctx, "/preserve");
    },
  });

  pi.registerShortcut("alt+t", {
    description: "Toggle preserving past thinking in context",
    handler: async (ctx) => setEnabled(!enabled, ctx, "alt+t"),
  });

  pi.on("before_provider_request", (event) => {
    if (enabled) return;
    const payload = event.payload as { messages?: WireMessage[] } | undefined;
    const messages = payload?.messages;
    if (!Array.isArray(messages)) return;

    let stripped = 0;
    const next = messages.map((msg) => {
      if (!msg || typeof msg !== "object") return msg;
      let copy: WireMessage | null = null;
      for (const field of REASONING_FIELDS) {
        const value = msg[field];
        const empty =
          value == null ||
          (typeof value === "string" && value.length === 0) ||
          (Array.isArray(value) && value.length === 0);
        if (empty) continue;
        if (!copy) copy = { ...msg };
        if (typeof value === "string") stripped += value.length;
        delete copy[field];
      }
      return copy ?? msg;
    });

    lastStrippedChars = stripped;
    return { ...payload, messages: next };
  });
}