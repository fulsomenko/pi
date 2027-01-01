import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Engine health endpoints (DIRECT ports on the GPU box), for live load
// feedback. Keep in sync with ENGINE_SERVICE in engine.sh and the
// engine-switch extension's ENGINE_HEALTH.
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

// pi provider name per engine sub (inverse of engine-switch's PROVIDER_ENGINE).
const SUB_PROVIDER: Record<string, string> = {
  ollama: "ollama",
  llama: "llamacpp",
  ampere: "llamampere",
  "vendor-iq4nl": "llamampere-iq4nl",
  "vendor-q80": "llamampere-q80",
  nemotron: "llamampere-nemotron",
  "nemotron-4b": "llamampere-nemotron-4b",
  dory: "vllm-dory",
};

const ENGINE_HOST = process.env.ENGINE_HOST || "a-workstation";
// `engine <sub>` waits up to 120s internally (and its wait_for accepts any
// HTTP response, so we re-poll for a real 2xx below); leave room.
const ENGINE_CMD_TIMEOUT_MS = 240_000;
const ENGINE_UP_TIMEOUT_MS = 300_000;
const DEFAULT_SUBAGENT_TIMEOUT_S = 600;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Read the first model id of a provider from the agent dir's models.json.
// Lets the tool work without hard-coding model ids (they change with the
// quant / fork); override with the `model` parameter.
function defaultModelFor(provider: string): string | undefined {
  const dir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  try {
    const raw = fs.readFileSync(path.join(dir, "models.json"), "utf8");
    const parsed = JSON.parse(raw);
    const models = parsed?.providers?.[provider]?.models;
    if (Array.isArray(models) && models.length > 0 && typeof models[0].id === "string") {
      return models[0].id;
    }
  } catch {
    // fall through to undefined
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  // Serialize subagent runs: only one engine handoff at a time (the GPU is
  // either/or), and parallel `engine` invocations would race the VRAM gate.
  let chain: Promise<unknown> = Promise.resolve();
  // Unchained performers on an engine that already holds the card. A
  // restoring handoff drains these before evacuating -- it must not kill a
  // parallel performer's engine mid-run.
  let activePerformers = 0;

  // Probe one engine's health via ssh+curl on the GPU box. Returns true only
  // for a real 2xx (the engine CLI's own wait_for accepts 503 mid-load).
  const probeHealth = async (sub: string): Promise<boolean> => {
    const url = ENGINE_HEALTH[sub];
    if (!url) return false;
    try {
      const res = await pi.exec(
        "ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", ENGINE_HOST,
         `curl -s --max-time 2 -o /dev/null -w '%{http_code}' '${url}'`],
        { timeout: 8_000 },
      );
      return res.code === 0 && /^2\d\d$/.test(res.stdout.trim());
    } catch {
      return false;
    }
  };

  // Which engine (if any) holds the card right now? Parallel probes; only one
  // can answer 2xx at a time.
  const findHolder = async (): Promise<string | undefined> => {
    const results = await Promise.all(
      Object.keys(ENGINE_HEALTH).map(async (sub) => ((await probeHealth(sub)) ? sub : undefined)),
    );
    return results.find((s) => s !== undefined);
  };

  // Poll a target engine until it really serves (2xx) or the deadline passes.
  const waitForUp = async (sub: string, ctx: ExtensionContext): Promise<boolean> => {
    const startedAt = Date.now();
    let lastNotify = 0;
    while (Date.now() - startedAt < ENGINE_UP_TIMEOUT_MS) {
      if (await probeHealth(sub)) return true;
      const secs = Math.round((Date.now() - startedAt) / 1000);
      // Progress ping every ~20s so a cold load is never silent.
      if (secs - lastNotify >= 20) {
        lastNotify = secs;
        ctx.ui.notify(`subagent: '${sub}' still loading... ${secs}s`, "info");
      }
      await sleep(2_000);
    }
    return false;
  };

  // Run the headless performer pi on the given provider/model. Returns its
  // stdout (or throws with stderr on non-zero exit / timeout / abort).
  const runPerformer = (
    provider: string,
    modelId: string,
    task: string,
    timeoutS: number,
    signal: AbortSignal | undefined,
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      const args = ["-p", "--no-session", "-ne", "--provider", provider, "--model", modelId, task];
      const child = spawn("pi", args, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`subagent timed out after ${timeoutS}s`));
      }, timeoutS * 1000);
      const onAbort = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (d: Buffer) => { stdout += d; });
      child.stderr.on("data", (d: Buffer) => { stderr += d; });
      child.on("error", (err) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(err); });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(new Error("subagent aborted"));
        else if (code === 0) resolve(stdout);
        else reject(new Error(`subagent exited with code ${code}: ${stderr.slice(-2000)}`));
      });
    });

  pi.registerTool({
    name: "subagent",
    label: "Subagent (engine-switching)",
    description:
      "Delegate a self-contained task to a one-shot subagent running on a SMALL/FAST engine " +
      "(default nemotron-4b) while the main conversation keeps the large model. The tool " +
      "switches the GPU engine to the subagent's engine, runs a headless pi on it, then " +
      "switches back to the original engine before returning. Use for mechanical/parallel " +
      "work (boilerplate, lookups, formatting) that should not burn the big model's context. " +
      "Runs needing a different engine are serialized (one GPU); runs on the engine already " +
      "holding the card execute concurrently.",
    parameters: Type.Object({
      task: Type.String({ description: "The full, self-contained task for the subagent (it sees only this text)." }),
      engine: Type.Optional(
        Type.String({
          description:
            "Engine sub to run the performer on: ollama | llama | ampere | vendor-iq4nl | " +
            "vendor-q80 | nemotron | nemotron-4b | dory (default nemotron-4b).",
        }),
      ),
      model: Type.Optional(
        Type.String({ description: "Model id override; default is the first model of the engine's provider." }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Number({ description: `Kill the performer after this many seconds (default ${DEFAULT_SUBAGENT_TIMEOUT_S}).` }),
      ),
    }),
    async execute(_toolCallId, params: { task: string; engine?: string; model?: string; timeoutSeconds?: number }, signal, _onUpdate, ctx) {
      const target = params.engine || "nemotron-4b";
      if (!(target in SUB_PROVIDER)) {
        throw new Error(`unknown engine '${target}' (ollama | llama | ampere | vendor-iq4nl | vendor-q80 | nemotron | nemotron-4b | dory)`);
      }
      const provider = SUB_PROVIDER[target];
      const modelId = params.model || defaultModelFor(provider);
      if (!modelId) {
        throw new Error(`no model id for provider '${provider}' in models.json; pass \`model\` explicitly`);
      }
      const timeoutS = params.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_S;

      // What is the card serving right now? This is what we hand back after.
      let holder = await findHolder();
      // Fallback: the parent session's own provider's engine.
      if (!holder) {
        const parentProvider = ctx.model?.provider;
        const sub = parentProvider
          ? Object.entries(SUB_PROVIDER).find(([, p]) => p === parentProvider)?.[0]
          : undefined;
        holder = sub;
      }

      const finish = (output: string, switched: boolean) => ({
        content: [{ type: "text", text: output.trim() || "(subagent produced no output)" }],
        details: { engine: target, model: modelId, switched, restored: switched ? holder ?? null : null },
      });

      if (holder === target) {
        // The card already serves the target: no handoff, no restore. Run
        // unchained so concurrent subagents overlap -- the engine batches
        // their requests.
        activePerformers += 1;
        try {
          return finish(await runPerformer(provider, modelId, params.task, timeoutS, signal), false);
        } finally {
          activePerformers -= 1;
        }
      }

      const run = async () => {
        let switched = false;
        ctx.ui.notify(`subagent: handing the GPU to '${target}' for the performer (restoring '${holder ?? "?"}' after) ...`, "info");
        try {
          await pi.exec("engine", [target], { timeout: ENGINE_CMD_TIMEOUT_MS });
        } catch (err) {
          // engine CLI missing / ssh down: proceed on whatever is serving
          // rather than failing the whole delegation.
          ctx.ui.notify(`subagent: 'engine ${target}' failed (${err instanceof Error ? err.message : String(err)}); running performer on the current engine`, "warning");
        }
        if (!(await waitForUp(target, ctx))) {
          throw new Error(`engine '${target}' did not serve within ${ENGINE_UP_TIMEOUT_MS / 1000}s`);
        }
        switched = true;

        try {
          return finish(await runPerformer(provider, modelId, params.task, timeoutS, signal), true);
        } finally {
          // Always hand the card back -- even on performer failure/abort --
          // so the parent's next provider request finds its engine healthy
          // (engine-switch's self-heal gate would otherwise restart it and
          // could race the performer). Drain unchained performers first:
          // evacuating would kill an engine they are still using.
          if (switched && holder && holder !== target) {
            while (activePerformers > 0) await sleep(1_000);
            ctx.ui.notify(`subagent: restoring '${holder}' ...`, "info");
            try {
              await pi.exec("engine", [holder], { timeout: ENGINE_CMD_TIMEOUT_MS });
              await waitForUp(holder, ctx);
            } catch (err) {
              ctx.ui.notify(`subagent: restore of '${holder}' failed (${err instanceof Error ? err.message : String(err)}); the engine-switch health gate will self-heal it on the next message`, "warning");
            }
          }
        }
      };
      // Serialize: chain onto any previous subagent run (both success and
      // failure paths must release the chain).
      const chained = chain.then(run, run);
      chain = chained.catch(() => {});
      return chained;
    },
  });
}