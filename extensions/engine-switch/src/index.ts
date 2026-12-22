import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// The five inference engines on a-workstation are an either/or on the one GPU
// (each llama-server unit VRAM-gates on the others being down). pi's /model
// picker already lists models from all of them (ollama, llamacpp,
// llamampere, llamampere-iq4nl, llamampere-q80), but selecting a model used to
// leave the operator to run `engine <x>` by hand in another terminal.
//
// This extension closes the loop: on `model_select` it runs the `engine`
// script (dotfiles scripts/engine/engine.sh, on PATH via the scripts system)
// to hand the GPU to the engine that serves the selected model.
//
// The switch is AWAITED, not fire-and-forget. Pi awaits model_select handlers
// before the selection completes, and the handoff stops the old engine first
// (VRAM either/or) and then cold-loads the new one (~1-2 min before its port
// accepts connections). Firing the switch in the background -- as this
// extension originally did -- meant pi's first requests hit the scribe proxy's
// `backend_unreachable` 502 and were logged as empty error turns: the "bricked
// harness" of 2026-12-22. Awaiting makes the TUI show "switching to <x>..."
// (the event loop stays free, so the footer keeps rendering) and the first
// message goes out only once `engine <x>` reports the target healthy.
//
// Switches are serialized, never aborted: killing `engine` mid-handoff can
// leave the GPU with no engine loading at all (old one stopped, new one
// killed before it binds). A newer selection queues behind the running one.
//
// On `session_start` the extension reconciles: pi does NOT fire model_select
// when a session restores its model, so restarting pi onto a provider whose
// engine is stopped (the GPU was handed elsewhere by an earlier session) used
// to brick the fresh session silently. session_start now checks who holds the
// VRAM (`engine status`) and, if it isn't the current provider's engine,
// starts the handoff in the background; the before_provider_request gate
// holds the first request until the handoff settles.
//
// a-workstation carries a scoped NOPASSWD sudoers rule (exact units + verbs,
// see dotfiles a-workstation/a-workstation-specific.nix), so `engine`'s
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

// `engine status` verdict line "engine: OK: <holder> serving ..." -> sub.
const HOLDER_ENGINE: Record<string, string> = {
  llama: "llama",
  llamampere: "ampere",
  "vendor-iq4nl": "vendor-iq4nl",
  "vendor-q80": "vendor-q80",
  ollama: "ollama",
};

// engine switch_to waits up to 120s for the target's /health, plus stop calls
// for the other four units; give it room but not forever.
const ENGINE_TIMEOUT_MS = 240_000;
// `engine status` is a quick nvidia-smi/systemctl probe; don't stall startup.
const STATUS_TIMEOUT_MS = 30_000;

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
  // Serialized handoffs. Each runEngine() call chains onto switchChain and
  // returns its own promise; pendingSwitches counts queued+running switches
  // so before_provider_request can gate on "any handoff in progress".
  let switchChain: Promise<void> = Promise.resolve();
  let pendingSwitches = 0;

  const setStatus = (ctx: ExtensionContext, value: string | undefined) => {
    ctx.ui.setStatus("engine", value);
  };

  const runEngine = (
    sub: string,
    ctx: ExtensionContext,
    reason: string,
  ): Promise<void> => {
    pendingSwitches++;
    setStatus(ctx, `switching to ${sub}...`);
    ctx.ui.notify(`engine-switch (${reason}): handing the GPU to '${sub}' ...`, "info");
    const task = switchChain.then(async () => {
      try {
        const res = await pi.exec("engine", [sub], { timeout: ENGINE_TIMEOUT_MS });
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
        engineMissing = true;
        setStatus(ctx, undefined);
        ctx.ui.notify(
          `engine-switch: cannot run 'engine' (${errMessage(err)}) -- auto-switching disabled for this session; use '/engine auto off' to silence`,
          "error",
        );
      }
    });
    switchChain = task;
    void task.finally(() => {
      pendingSwitches--;
    });
    return task;
  };

  pi.on("session_start", async (_event, ctx) => {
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
    if (!auto || engineMissing) return;

    // Reconcile the GPU with the restored model. model_select does NOT fire
    // on session restore, so without this a pi restarted onto a provider
    // whose engine is stopped talks to a dead endpoint (bricked session).
    const sub = ctx.model ? PROVIDER_ENGINE[ctx.model.provider] : undefined;
    if (!sub) return; // provider has no engine of its own (e.g. remote APIs)
    let status: string;
    try {
      const res = await pi.exec("engine", ["status"], { timeout: STATUS_TIMEOUT_MS });
      status = `${res.stdout}\n${res.stderr}`;
    } catch {
      return; // no engine tooling here; stay quiet (runEngine will notify if used)
    }
    const holder = status.match(/engine: OK: (\S+) serving/)?.[1];
    const holderSub = holder ? HOLDER_ENGINE[holder] : undefined;
    if (holderSub === sub) return; // the right engine already holds the card
    // Someone else holds the VRAM, or nothing healthy is serving: hand over.
    // Not awaited -- session_start must not stall startup for the (~2 min)
    // cold load; before_provider_request gates the first request instead.
    void runEngine(sub, ctx, "session_start reconcile");
  });

  pi.on("model_select", async (event, ctx) => {
    if (!auto || engineMissing) return;
    const sub = PROVIDER_ENGINE[event.model.provider];
    if (!sub) return; // provider has no engine of its own (e.g. remote APIs)
    const reason = event.source === "cycle" ? "Ctrl+P" : "/model";
    // Awaited on purpose: pi completes the model selection only after the
    // target engine's /health passes, so no request can land in the
    // handoff window. The TUI keeps rendering; progress is in the footer.
    await runEngine(sub, ctx, reason);
  });

  pi.on("before_provider_request", async (_event, ctx) => {
    // Gate: hold provider requests while a handoff is in progress (only
    // reachable via the session_start reconcile, which deliberately does
    // not block startup). Without this the first message would eat the
    // proxy's backend_unreachable 502 mid-cold-load.
    if (engineMissing || pendingSwitches === 0) return;
    const provider = ctx.model?.provider;
    if (!provider || !PROVIDER_ENGINE[provider]) return; // remote API: irrelevant
    await switchChain.catch(() => {});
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
          const res = await pi.exec("engine", ["status"], { timeout: STATUS_TIMEOUT_MS });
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