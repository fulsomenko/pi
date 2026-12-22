import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// The five inference engines on a-workstation are an either/or on the one GPU
// (each llama-server unit VRAM-gates on the others being down). pi's /model
// picker already lists models from all of them (ollama, llamacpp,
// llamampere, llamampere-iq4nl, llamampere-q80), but selecting a model used to
// leave the operator to run `engine <x>` by hand in another terminal.
//
// This extension closes the loop: on `model_select` it runs the `engine`
// script (dotfiles scripts/engine/engine.sh, on PATH via the scripts system)
// to hand the GPU to the engine that serves the selected model. The switch is
// fire-and-forget -- it runs in the background while pi talks to the new
// model, with progress in the footer status. a-workstation carries a scoped
// NOPASSWD sudoers rule (exact units + verbs, see
// dotfiles a-workstation/a-workstation-specific.nix), so `engine`'s
// stop/start calls work headless -- no password prompt, no tty needed.
//
// Commands:
//   /engine                 show engine status
//   /engine <sub|provider>  switch manually (e.g. `engine llama`, `ollama`)
//   /engine auto [on|off]   toggle auto-switch on model_select (persisted)

// pi provider name -> `engine` subcommand. Keep in sync with
// ai.llamaServer.instances in dotfiles and ENGINE_SERVICE in engine.sh.
const PROVIDER_ENGINE: Record<string, string> = {
  ollama: "ollama",
  llamacpp: "llama",
  llamampere: "ampere",
  "llamampere-iq4nl": "vendor-iq4nl",
  "llamampere-q80": "vendor-q80",
};

// engine switch_to waits up to 120s for the target's /health, plus stop calls
// for the other four units; give it room but not forever.
const ENGINE_TIMEOUT_MS = 240_000;

const errMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const tail = (s: string, lines = 3): string =>
  s
    .trim()
    .split("\n")
    .slice(-lines)
    .join(" / ");

export default function (pi: ExtensionAPI) {
  // Auto-switch on model_select. ON by default; toggled with
  // `/engine auto on|off`, persisted per session via appendEntry.
  let auto = true;
  // Once `engine` turns out to be missing (pi on a host without the scripts
  // system, or no ssh access to a-workstation), stop re-attempting on every
  // model selection -- notify once instead.
  let engineMissing = false;
  // The in-flight switch, if any. A newer model selection aborts it: the
  // engine handoff is a single-card either/or, so only the last request
  // should win.
  let inFlight: { controller: AbortController; sub: string } | null = null;

  const setStatus = (ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1], value: string | undefined) => {
    ctx.ui.setStatus("engine", value);
  };

  const runEngine = async (
    sub: string,
    ctx: Parameters<Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]>[1],
    reason: string,
  ) => {
    inFlight?.controller.abort();
    const controller = new AbortController();
    inFlight = { controller, sub };

    setStatus(ctx, `switching to ${sub}...`);
    ctx.ui.notify(`engine-switch (${reason}): handing the GPU to '${sub}' ...`, "info");
    try {
      const res = await pi.exec("engine", [sub], {
        signal: controller.signal,
        timeout: ENGINE_TIMEOUT_MS,
      });
      if (controller.signal.aborted) return; // superseded by a newer switch
      if (res.code === 0) {
        setStatus(ctx, sub);
        ctx.ui.notify(`engine-switch: '${sub}' is up`, "info");
      } else {
        setStatus(ctx, `${sub} FAILED`);
        ctx.ui.notify(
          `engine-switch: '${sub}' failed (exit ${res.code}): ${tail(res.stderr || res.stdout)}`,
          "error",
        );
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      engineMissing = true;
      setStatus(ctx, undefined);
      ctx.ui.notify(
        `engine-switch: cannot run 'engine' (${errMessage(err)}) -- auto-switching disabled for this session; use '/engine auto off' to silence`,
        "error",
      );
    } finally {
      if (inFlight?.controller === controller) inFlight = null;
    }
  };

  pi.on("session_start", (_event, ctx) => {
    // Restore the auto-switch toggle for resumed sessions.
    try {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "custom" && entry.customType === "engine-switch") {
          auto = (entry.data as { auto?: boolean } | undefined)?.auto !== false;
        }
      }
    } catch {
      // Non-interactive contexts may lack a session manager; keep the default.
    }
    if (!auto) setStatus(ctx, "engine auto: off");
  });

  pi.on("model_select", (event, ctx) => {
    if (!auto || engineMissing) return;
    const sub = PROVIDER_ENGINE[event.model.provider];
    if (!sub) return; // provider has no engine of its own (e.g. remote APIs)
    const reason = event.source === "cycle" ? "Ctrl+P" : "/model";
    // Fire-and-forget: the handler must not block the TUI for the (up to
    // ~2 min) switch; progress lands in the footer status + notifications.
    void runEngine(sub, ctx, reason);
  });

  pi.registerCommand("engine", {
    description:
      "Inference engine: /engine [status | <sub> | auto on|off] (sub: ollama llama ampere vendor-iq4nl vendor-q80)",
    handler: async (args, ctx) => {
      const [cmd, arg] = (args || "").trim().split(/\s+/);

      if (cmd === "auto") {
        const next = arg === "on" ? true : arg === "off" ? false : !auto;
        auto = next;
        try {
          pi.appendEntry("engine-switch", { auto });
        } catch {
          // No session (print/json mode) -- state still applies for this process.
        }
        setStatus(ctx, auto ? undefined : "engine auto: off");
        ctx.ui.notify(`engine-switch: auto-switch ${auto ? "ON" : "OFF"}`, "info");
        return;
      }

      // Accept either engine subcommands or pi provider names.
      const sub = PROVIDER_ENGINE[cmd ?? ""] ?? (cmd ? (Object.values(PROVIDER_ENGINE).includes(cmd) ? cmd : undefined) : undefined);
      if (cmd && !sub) {
        ctx.ui.notify(
          `engine: unknown '${cmd}' (ollama | llama | ampere | vendor-iq4nl | vendor-q80 | status | auto on|off)`,
          "warning",
        );
        return;
      }

      try {
        if (sub) {
          engineMissing = false;
          await runEngine(sub, ctx, "/engine");
        } else {
          ctx.ui.notify("engine-switch: checking status ...", "info");
          const res = await pi.exec("engine", ["status"], { timeout: 30_000 });
          const out = (res.stdout || "").trim() || (res.stderr || "").trim();
          ctx.ui.notify(out ? `engine status:\n${out}` : "engine status: no output", res.code === 0 ? "info" : "error");
        }
      } catch (err) {
        engineMissing = true;
        ctx.ui.notify(`engine-switch: cannot run 'engine' (${errMessage(err)})`, "error");
      }
    },
  });
}