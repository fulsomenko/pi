import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// The inference engines on a-workstation are an either/or on the one GPU
// (each llama-server unit VRAM-gates on the others being down). pi's /model
// picker lists models from all of them (ollama, llamacpp, llamampere,
// llamampere-iq4nl, llamampere-q80, llamampere-nemotron,
// llamampere-nemotron-4b), but selecting a model used to leave the operator
// to run `engine <x>` by hand in another terminal.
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
// Self-healing health gate (2026-12-29): the engine serving pi's CURRENT
// provider can die or be handed off OUTSIDE pi -- e.g. `engine ampere` typed
// in a shell, another session switching, or an agent running `engine ...`
// via its bash tool (the "bricked conversation" of 2026-12-29: every request
// 502'd with backend_unreachable and nothing recovered, because model_select
// and session_start never fire again). before_provider_request now probes
// the current provider's engine (TTL-cached, edge-triggered) and, on the
// ok -> down transition, restarts it and holds the request until it serves.
//
// In-memory model preference (2026-12-22): all five engine providers serve
// the same qwen4:35b-a3b weights, so cold-loading a different engine for the
// same model is a ~1 min wait for nothing. Selections therefore go through
// two guards before any handoff: (1) if the selected provider's engine is
// already serving, do nothing -- re-selecting the active engine must not run
// `engine <sub>` (whose restart semantics throw away a warm model); (2) for
// NON-EXPLICIT selections only (source "restore"), if another engine already
// holds the card and serves the SAME model id (modelRegistry.find on the
// holder's provider only matches when the ids agree), pi.setModel() redirects
// the selection to the holder instead. EXPLICIT picks -- the /model picker
// (source "set") and Ctrl+P cycling (source "cycle") -- are ALWAYS honored:
// the Qwen4 llama providers serve the same weights but DIFFERENT engine
// builds (quant provenance, PLE/drafter), so an explicit provider choice is
// often a deliberate engine comparison and must not be second-guessed
// (2026-12-29). The two nemotron providers serve DIFFERENT weights, so guard
// 2's id-match can never bounce a pick between a nemotron and a Qwen4 engine.
// Manual `/engine <sub>` always forces the handoff, bypassing both guards.
//
// a-workstation carries a scoped NOPASSWD sudoers rule (exact units + verbs,
// see dotfiles a-workstation/a-workstation-specific.nix), so `engine`'s
// stop/start calls work headless -- no password prompt, no tty needed.
//
// Send-time unload guard (2026-12-31): hopping between pi sessions whose
// providers sit on DIFFERENT engines, sending a message in session A
// (engine X) while engine Y holds the GPU makes the health gate unload Y
// and cold-load X -- usually by accident. The `input` handler intercepts
// the first interactive message that would cause exactly that handoff and
// asks first:
//   - Switch: run the handoff now (awaited), then send.
//   - Send via <holder>: offered only when the holder serves the SAME
//     model id (same weights); redirects the session onto the holder's
//     provider and sends -- nothing is unloaded.
//   - Cancel / Esc: drop the send and put the text back in the editor.
// Toggled with `/engine guard on|off` (persisted like `auto`). Skipped in
// print/JSON mode (no UI to ask), for extension-injected input, and for
// providers that have no engine of their own (remote APIs).
//
// Commands:
//   /engine                 show engine status
//   /engine <sub|provider>  switch manually (e.g. `engine llama`, `ollama`)
//   /engine auto [on|off]   toggle auto-switch on model_select (persisted)
//   /engine guard [on|off]  toggle the send-time unload guard (persisted)

// pi provider name -> `engine` subcommand. Keep in sync with
// ai.llamaServer.instances in dotfiles and ENGINE_SERVICE in engine.sh.
const PROVIDER_ENGINE: Record<string, string> = {
  ollama: "ollama",
  llamacpp: "llama",
  llamampere: "ampere",
  "llamampere-iq4nl": "vendor-iq4nl",
  "llamampere-q80": "vendor-q80",
  "llamampere-nemotron": "nemotron",
  "llamampere-nemotron-4b": "nemotron-4b",
  "vllm-dory": "dory",
};

// Reverse map: engine sub -> pi provider name (for redirecting a selection
// onto whichever engine already holds the card).
const SUB_PROVIDER: Record<string, string> = Object.fromEntries(
  Object.entries(PROVIDER_ENGINE).map(([provider, sub]) => [sub, provider]),
);

// `engine status` verdict line "engine: OK: <holder> serving ..." -> sub.
const HOLDER_ENGINE: Record<string, string> = {
  llama: "llama",
  llamampere: "ampere",
  "vendor-iq4nl": "vendor-iq4nl",
  "vendor-q80": "vendor-q80",
  nemotron: "nemotron",
  "nemotron-4b": "nemotron-4b",
  dory: "dory",
  ollama: "ollama",
};

// Health endpoints per engine sub, for live load feedback. Keep in sync with
// ENGINE_SERVICE / the ports in engine.sh.
const ENGINE_HEALTH: Record<string, string> = {
  llama: "http://127.0.0.1:18080/health",
  ampere: "http://127.0.0.1:18082/health",
  "vendor-iq4nl": "http://127.0.0.1:18084/health",
  "vendor-q80": "http://127.0.0.1:18086/health",
  nemotron: "http://127.0.0.1:18088/health",
  "nemotron-4b": "http://127.0.0.1:18090/health",
  dory: "http://127.0.0.1:18092/health",
  ollama: "http://127.0.0.1:11437/api/version",
};

// `engine status` prints "services: <is-active per unit>" in this order;
// used to tell "target is mid-cold-load (active)" from "target is down".
// Must match the `systemctl is-active` order engine.sh's status prints.
const SERVICE_ORDER = [
  "ollama",
  "llama-server",
  "llama-server-ampere",
  "llama-server-vendor-iq4nl",
  "llama-server-vendor-q80",
  "llama-server-nemotron",
  "llama-server-nemotron-4b",
  "vllm-dory",
];
const SUB_SERVICE_INDEX: Record<string, number> = {
  ollama: 0,
  llama: 1,
  ampere: 2,
  "vendor-iq4nl": 3,
  "vendor-q80": 4,
  nemotron: 5,
  "nemotron-4b": 6,
  dory: 7,
};

const ENGINE_HOST = process.env.ENGINE_HOST || "a-workstation";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// engine switch_to waits up to 120s for the target's /health, plus stop calls
// for the other four units; give it room but not forever.
const ENGINE_TIMEOUT_MS = 240_000;
// `engine status` is a quick nvidia-smi/systemctl probe; don't stall startup.
const STATUS_TIMEOUT_MS = 30_000;
// Min interval between health-gate probes in before_provider_request, so the
// self-heal check costs at most one ssh curl per TTL window, not per request.
const HEALTH_GATE_TTL_MS = 10_000;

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
  // Send-time unload guard (see header). ON by default; `/engine guard
  // on|off`, persisted alongside `auto` in the same appendEntry record.
  let guard = true;
  // TTL cache for the input guard's holder probe (findHolderSub is 7
  // parallel ssh curls; don't pay that on every message). Invalidated on
  // a successful handoff.
  let cachedHolder: { value: string | undefined; at: number } | undefined;
  const HOLDER_CACHE_TTL_MS = 5_000;
  const getHolder = async (): Promise<string | undefined> => {
    const now = Date.now();
    if (cachedHolder && now - cachedHolder.at < HOLDER_CACHE_TTL_MS) {
      return cachedHolder.value;
    }
    const value = await findHolderSub();
    cachedHolder = { value, at: now };
    return value;
  };
  // Once `engine` turns out to be missing (pi on a host without the scripts
  // system, or no ssh access to a-workstation), stop re-attempting on every
  // model selection -- notify once instead.
  let engineMissing = false;
  // Re-entrancy guard: pi.setModel() fires model_select again (source "set").
  // While a redirect is in flight, the model_select handler must not treat
  // that re-fired event as a new selection.
  let redirecting = false;
  // Serialized handoffs. Each runEngine() call chains onto switchChain and
  // returns its own promise; pendingSwitches counts queued+running switches
  // so before_provider_request can gate on "any handoff in progress".
  let switchChain: Promise<void> = Promise.resolve();
  let pendingSwitches = 0;
  // Health-gate state: when the current provider's engine was last probed and
  // whether it answered. `undefined` = never probed this session.
  let lastHealthCheck = 0;
  let lastHealthOk: boolean | undefined;

  const setStatus = (ctx: ExtensionContext, value: string | undefined) => {
    ctx.ui.setStatus("engine", value);
  };

  // Which engine (if any) answers /health right now? One ssh round-trip, all
  // five endpoints probed in parallel; only one can hold the card at a time.
  const findHolderSub = async (): Promise<string | undefined> => {
    const subs = Object.keys(ENGINE_HEALTH);
    const results = await Promise.all(
      subs.map(async (sub) => (await probeHealth(sub) ? sub : undefined)),
    );
    return results.find((s) => s !== undefined);
  };

  // Probe the target engine's health endpoint on the GPU box. Cheap (curl on
  // localhost via ssh); used for live "still loading..." feedback.
  const probeHealth = async (sub: string): Promise<boolean> => {
    const url = ENGINE_HEALTH[sub];
    if (!url) return false;
    try {
      const res = await pi.exec(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", ENGINE_HOST, `curl -s --max-time 2 -o /dev/null -w '%{http_code}' '${url}'`],
        { timeout: 8_000 },
      );
      return res.code === 0 && /2../.test(res.stdout.trim());
    } catch {
      return false;
    }
  };

  // Poll health until up or the deadline passes; reports progress via the
  // footer status so a cold load is never a silent minute+.
  const waitForHealth = async (
    sub: string,
    ctx: ExtensionContext,
    startedAt: number,
    deadlineMs: number,
  ): Promise<boolean> => {
    let probing = false;
    let up = false;
    const timer = setInterval(() => {
      const secs = Math.round((Date.now() - startedAt) / 1000);
      if (up) return;
      setStatus(ctx, `${sub} loading... ${secs}s`);
      if (!probing) {
        probing = true;
        void probeHealth(sub).then((ok) => {
          probing = false;
          if (ok && !up) {
            up = true;
            setStatus(ctx, `${sub}: UP (${secs}s)`);
          }
        });
      }
    }, 1_000);
    try {
      while (Date.now() - startedAt < deadlineMs) {
        if (await probeHealth(sub)) {
          up = true;
          return true;
        }
        await sleep(2_000);
      }
      return false;
    } finally {
      clearInterval(timer);
    }
  };

  const runEngine = (
    sub: string,
    ctx: ExtensionContext,
    reason: string,
  ): Promise<void> => {
    pendingSwitches++;
    setStatus(ctx, `switching to ${sub}...`);
    ctx.ui.notify(
      `engine-switch (${reason}): handing the GPU to '${sub}' ... the model cold-loads in ~1-2 min; you'll be told when it's serving`,
      "info",
    );
    const task = switchChain.then(async () => {
      const startedAt = Date.now();
      try {
        // Run the handoff and, in parallel, poll the target's health so the
        // footer shows live progress instead of a silent minute+.
        const [, execRes] = await Promise.all([
          waitForHealth(sub, ctx, startedAt, ENGINE_TIMEOUT_MS - 30_000),
          pi.exec("engine", [sub], { timeout: ENGINE_TIMEOUT_MS }),
        ]);
        const secs = Math.round((Date.now() - startedAt) / 1000);
        if (execRes.code === 0) {
          setStatus(ctx, sub);
          // The GPU holder changed; refresh the input guard's cache.
          cachedHolder = { value: sub, at: Date.now() };
          ctx.ui.notify(`engine-switch: '${sub}' is serving (${secs}s)`, "info");
        } else {
          setStatus(ctx, `${sub} FAILED`);
          ctx.ui.notify(
            `engine-switch: '${sub}' failed after ${secs}s (exit ${execRes.code}): ${tail(execRes.stderr || execRes.stdout)}`,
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
          const data = entry.data as { auto?: boolean; guard?: boolean } | undefined;
          auto = data?.auto !== false;
          guard = data?.guard !== false;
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

    // Someone else holds the card. If they serve the SAME model id, redirect
    // the restored selection onto their provider instead of cold-loading the
    // restored engine for ~1 min to get the same weights.
    const modelId = ctx.model?.id;
    if (holderSub && modelId) {
      const inMemory = ctx.modelRegistry?.find(SUB_PROVIDER[holderSub], modelId);
      if (inMemory) {
        redirecting = true;
        void pi
          .setModel(inMemory)
          .then((ok) => {
            redirecting = false;
            if (ok) {
              ctx.ui.notify(
                `engine-switch: '${holderSub}' already has ${modelId} in memory -- using it instead of cold-loading '${sub}'`,
                "info",
              );
            } else {
              // Redirect failed (auth etc.): fall through to the normal handoff.
              void runEngine(sub, ctx, "session_start reconcile");
            }
          })
          .catch(() => {
            redirecting = false;
            void runEngine(sub, ctx, "session_start reconcile");
          });
        return;
      }
    }

    // The target unit may be ACTIVE-but-still-cold-loading (e.g. a previous
    // session's switch is in flight). Restarting it would throw away a minute
    // of loading and strand the GPU twice over -- wait for its health first,
    // and only take over if it never comes up.
    const services = status.match(/^services: (.+)$/m)?.[1]?.trim().split(/\s+/) ?? [];
    const idx = SUB_SERVICE_INDEX[sub];
    if (idx !== undefined && services[idx] === "active") {
      ctx.ui.notify(
        `engine-switch: '${sub}' is already loading; waiting for it to serve before the first message ...`,
        "info",
      );
      void (async () => {
        const startedAt = Date.now();
        const up = await waitForHealth(sub, ctx, startedAt, ENGINE_TIMEOUT_MS);
        if (!up) void runEngine(sub, ctx, "session_start reconcile");
      })();
      return;
    }

    // Someone else holds the VRAM, or the target is down: hand over.
    // Not awaited -- session_start must not stall startup for the (~2 min)
    // cold load; before_provider_request gates the first request instead.
    void runEngine(sub, ctx, "session_start reconcile");
  });

  pi.on("model_select", async (event, ctx) => {
    if (!auto || engineMissing || redirecting) return;
    const sub = PROVIDER_ENGINE[event.model.provider];
    if (!sub) return; // provider has no engine of its own (e.g. remote APIs)

    // Guard 1: the selected engine is already serving -- nothing to hand off.
    // Without this, re-selecting (or Ctrl+P cycling back onto) the active
    // engine would run `engine <sub>`, whose restart semantics throw away a
    // warm model for a ~1 min cold load.
    if (await probeHealth(sub)) {
      setStatus(ctx, sub);
      return;
    }

    // Guard 2: NON-EXPLICIT selections only (session "restore"). If another
    // engine already holds the card and serves the SAME model id, select that
    // provider instead of cold-loading the same weights for a minute.
    // modelRegistry.find on the holder's provider only matches when the model
    // ids agree, so a genuinely different model (e.g. a qwen3.8 tier under
    // ollama) still falls through to the cold load. Explicit /model ("set")
    // and Ctrl+P ("cycle") picks are deliberate -- the same model id on a
    // different engine is an engine comparison -- so they skip this guard.
    const explicit = event.source === "set" || event.source === "cycle";
    const holder = await findHolderSub();
    if (!explicit && holder && holder !== sub) {
      const inMemory = ctx.modelRegistry?.find(SUB_PROVIDER[holder], event.model.id);
      if (inMemory) {
        redirecting = true;
        void pi
          .setModel(inMemory)
          .then((ok) => {
            redirecting = false;
            if (ok) {
              ctx.ui.notify(
                `engine-switch: '${holder}' already has ${event.model.id} in memory -- using it instead of cold-loading '${sub}'`,
                "info",
              );
            } else {
              // Redirect failed (auth etc.): cold-load the selected engine.
              const reason = event.source === "cycle" ? "Ctrl+P" : "/model";
              void runEngine(sub, ctx, reason);
            }
          })
          .catch(() => {
            redirecting = false;
            const reason = event.source === "cycle" ? "Ctrl+P" : "/model";
            void runEngine(sub, ctx, reason);
          });
        return;
      }
    }

    // Guard 3: cold-load the selected engine. Awaited on purpose: pi
    // completes the model selection only after the target engine's /health
    // passes, so no request can land in the handoff window. The TUI keeps
    // rendering; progress is in the footer.
    const reason = event.source === "cycle" ? "Ctrl+P" : "/model";
    await runEngine(sub, ctx, reason);
  });

  // Send-time unload guard: intercept interactive input that would hand
  // the GPU from the current holder to this session's engine, and ask
  // before anything is unloaded. See the header for the option semantics.
  pi.on("input", async (event, ctx) => {
    if (!guard || engineMissing || !ctx.hasUI) return; // nothing to ask / no engine tooling
    if (event.source === "extension") return; // don't guard extension-injected sends
    const provider = ctx.model?.provider;
    const sub = provider ? PROVIDER_ENGINE[provider] : undefined;
    if (!sub) return; // remote API: no handoff possible
    const holder = await getHolder();
    // Nothing is loaded, or this session's engine already holds the card:
    // sending would not unload anything.
    if (!holder || holder === sub) return;

    // "Send via holder" is only offered when the holder serves the SAME
    // model id -- different weights (e.g. a nemotron holder vs a Qwen4
    // session) would silently answer with the wrong model.
    const modelId = ctx.model?.id;
    const holderModel = modelId && ctx.modelRegistry
      ? ctx.modelRegistry.find(SUB_PROVIDER[holder], modelId)
      : undefined;

    const switchLabel = `Switch to ${sub} (unload ${holder}, cold-load ~1-2 min)`;
    const cancelLabel = "Cancel (keep message in the input)";
    const options = holderModel
      ? [switchLabel, `Send via ${holder} (already loaded, same model)`, cancelLabel]
      : [switchLabel, cancelLabel];

    const choice = await ctx.ui.select(
      `Engine handoff: '${holder}' holds the GPU, this session uses '${sub}'. Sending now would unload '${holder}'.`,
      options,
    );

    const cancel = () => {
      // Esc or Cancel: drop the send, keep the message in the editor.
      // (Attached images cannot be restored to the editor -- text only.)
      ctx.ui.setEditorText(event.text);
      ctx.ui.notify("engine-switch: send cancelled; message kept in the input", "info");
      return { action: "handled" } as const;
    };
    if (choice === undefined || choice === cancelLabel) return cancel();

    if (holderModel && choice === options[1]) {
      // Send via the already-loaded engine: redirect this session onto the
      // holder's provider (same model id), like the session_start guard.
      // The re-fired model_select is suppressed by `redirecting`; the
      // holder is already serving, so no handoff happens.
      redirecting = true;
      let ok = false;
      try {
        ok = await pi.setModel(holderModel);
      } catch {
        ok = false;
      } finally {
        redirecting = false;
      }
      if (!ok) {
        ctx.ui.notify("engine-switch: redirect to holder failed; message kept in the input", "warning");
        return cancel();
      }
      return { action: "continue" };
    }

    // Switch: perform the handoff now (awaited, like model_select guard 3)
    // so the message only goes out once the target engine serves.
    await runEngine(sub, ctx, "input guard");
    return { action: "continue" };
  });

  pi.on("before_provider_request", async (_event, ctx) => {
    if (engineMissing) return;
    const provider = ctx.model?.provider;
    const sub = provider ? PROVIDER_ENGINE[provider] : undefined;
    if (!sub) return; // remote API: irrelevant

    // Gate 1: hold provider requests while a handoff is in progress (only
    // reachable via the session_start reconcile, which deliberately does
    // not block startup). Without this the first message would eat the
    // proxy's backend_unreachable 502 mid-cold-load.
    if (pendingSwitches > 0) {
      ctx.ui.notify("engine-switch: waiting for the engine handoff to finish before sending ...", "info");
      await switchChain.catch(() => {});
      if (engineMissing) return;
    }

    // Gate 2 (self-heal): the engine serving the CURRENT provider may have
    // died or been handed off outside pi (manual `engine <x>`, another
    // session, or an agent's bash tool). Probe on a TTL and, on the
    // ok -> down transition, restart the current provider's engine and hold
    // the request until it serves. Edge-triggered: while the engine stays
    // down (or the box is unreachable) we do NOT re-fire, so a dead ssh
    // endpoint can't cause a restart storm -- it re-arms once the engine
    // is seen healthy again or the user switches models manually.
    const now = Date.now();
    if (now - lastHealthCheck < HEALTH_GATE_TTL_MS) return;
    lastHealthCheck = now;
    const ok = await probeHealth(sub);
    const prev = lastHealthOk;
    lastHealthOk = ok;
    if (!ok && prev !== false) {
      ctx.ui.notify(
        `engine-switch: '${sub}' stopped serving (switched or died outside pi?) -- restarting it, first message will wait ...`,
        "warning",
      );
      await runEngine(sub, ctx, "health-gate");
      lastHealthOk = true; // re-arm the probe; runEngine notifies success/failure
      lastHealthCheck = Date.now();
    }
  });

  pi.registerCommand("engine", {
    description:
      "Inference engine: /engine [status | <sub> | auto on|off | guard on|off] (sub: ollama llama ampere vendor-iq4nl vendor-q80 nemotron nemotron-4b)",
    handler: async (args, ctx) => {
      const [cmd, arg] = (args || "").trim().split(/\s+/);

      if (cmd === "auto" || cmd === "guard") {
        const current = cmd === "auto" ? auto : guard;
        const next = arg === "on" ? true : arg === "off" ? false : !current;
        if (cmd === "auto") auto = next;
        else guard = next;
        try {
          pi.appendEntry("engine-switch", { auto, guard });
        } catch {
          // No session (print/json mode) -- state still applies for this process.
        }
        if (cmd === "auto") setStatus(ctx, auto ? undefined : "engine auto: off");
        ctx.ui.notify(
          `engine-switch: ${cmd === "auto" ? "auto-switch" : "send guard"} ${next ? "ON" : "OFF"}`,
          "info",
        );
        return;
      }

      // Accept either engine subcommands or pi provider names.
      const sub = PROVIDER_ENGINE[cmd ?? ""] ?? (cmd ? (Object.values(PROVIDER_ENGINE).includes(cmd) ? cmd : undefined) : undefined);
      if (cmd && !sub) {
        ctx.ui.notify(
          `engine: unknown '${cmd}' (ollama | llama | ampere | vendor-iq4nl | vendor-q80 | nemotron | nemotron-4b | status | auto on|off)`,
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