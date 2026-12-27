import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

/**
 * Engine-switch guard for the bash tool (companion to rm-guard and the
 * engine-switch extension).
 *
 * The five inference engines on a-workstation are an either/or on the one GPU:
 * `engine <sub>` stops whichever engine currently holds the card and
 * cold-loads another (~1-2 min). When an AGENT runs that via its bash tool --
 * or the operator runs it in a shell while pi is mid-conversation -- pi's
 * current provider goes dark and every request 502s (the "bricked
 * conversation" of 2026-12-29). The engine-switch extension's health gate
 * heals that AFTER the fact; this guard prevents it in the first place,
 * using the same tool_call blocking pattern as rm-guard.
 *
 * Scope:
 * - Only the `engine` command with a SWITCHING subcommand (ollama, llama,
 *   ampere, vendor-iq4nl, vendor-q80, nemotron, nemotron-4b, tune) is gated.
 *   Read-only uses (`engine`, `engine status`, `engine bench`) pass through.
 * - A switch to the engine pi is ALREADY talking to (current provider's
 *   engine) is a no-op handoff-wise and passes through.
 * - Everything else pauses on a yes/no confirm (`ctx.ui.confirm`); "no"
 *   blocks the call. Fails closed like rm-guard.
 *
 * NOTE: guards the *agent's* bash tool only, same as rm-guard. A human
 * typing `!cmd` or running `engine` in their own terminal is intentionally
 * not gated -- and the engine-switch health gate will recover the session
 * if they do.
 */

// pi provider name -> `engine` subcommand. Keep in sync with
// ai.llamaServer.instances in dotfiles, ENGINE_SERVICE in engine.sh, and
// PROVIDER_ENGINE in the engine-switch extension.
const PROVIDER_ENGINE: Record<string, string> = {
  ollama: "ollama",
  llamacpp: "llama",
  llamampere: "ampere",
  "llamampere-iq4nl": "vendor-iq4nl",
  "llamampere-q80": "vendor-q80",
  "llamampere-nemotron": "nemotron",
  "llamampere-nemotron-4b": "nemotron-4b",
};

// Subcommands that perform a handoff (stop the current engine, cold-load
// another). `tune` is included: it stops ollama for the sweep and spins up
// manual llama-servers. `status`/`bench`/no-arg are read-only and NOT here.
const SWITCHING_SUBS = new Set([
  "ollama", "llama", "ampere", "vendor-iq4nl", "vendor-q80",
  "nemotron", "nemotron-4b", "tune",
]);

// Words to skip before finding the leading command (wrappers, not the
// command itself). Same list as rm-guard.
const WRAPPER_WORDS = new Set(["sudo", "env", "command", "nohup", "time", "nice", "timeout"]);

// Find the first engine-switching subcommand in a bash command line, if any.
// Quotes are intentionally not parsed -- an occasional over-match only adds a
// confirm prompt; it never silently lets a handoff through.
export function engineSwitchTarget(command: string): string | undefined {
  const segments = command
    .split(/\n|;|&&|\|\||\|/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    // Find the leading command, skipping env assignments and wrappers
    // (e.g. `sudo engine`, `ENGINE_HOST=x engine`, `nohup engine`).
    let engineIdx = -1;
    for (const [i, token] of tokens.entries()) {
      if (token.includes("=")) continue; // env assignment
      if (WRAPPER_WORDS.has(token) && !token.includes("/")) continue;
      const base = token.split("/").pop() ?? token; // handle /path/to/engine
      if (base === "engine") engineIdx = i;
      break;
    }
    if (engineIdx < 0) continue;
    const sub = tokens
      .slice(engineIdx + 1)
      .map((a) => a.replace(/^["']|["']$/g, ""))
      .find((a) => a && !a.startsWith("-"));
    if (sub && SWITCHING_SUBS.has(sub)) return sub;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event: ToolCallEvent, ctx) => {
    if (event.toolName !== "bash") return; // only guard the bash tool

    const sub = engineSwitchTarget(event.input.command);
    if (!sub) return; // no engine handoff in this command -> let it run

    // Switching to the engine pi already talks to: no-op handoff, allow.
    const current = ctx.model ? PROVIDER_ENGINE[ctx.model.provider] : undefined;
    if (current === sub) return;

    const approved = await ctx.ui.confirm(
      "Engine switch",
      `'engine ${sub}' would hand the GPU to '${sub}'${current ? ` while pi is talking to '${current}'` : ""}.\n\n` +
        `This STOPS the current engine and cold-loads another (~1-2 min). pi's requests will fail ` +
        `until the switch completes (the engine-switch health gate may auto-recover the session).\n\n` +
        `Command:\n${event.input.command}`,
    );
    if (!approved) {
      return {
        block: true,
        reason: `Blocked by engine-guard ('engine ${sub}' would switch the GPU engine out from under pi -- use /model or /engine <sub> instead)`,
      };
    }
    // Approved: return void so pi proceeds with the call.
  });
}
