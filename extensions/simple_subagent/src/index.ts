import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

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
const ENGINE_CMD_TIMEOUT_MS = 240_000;
const ENGINE_UP_TIMEOUT_MS = 300_000;
const DEFAULT_SUBAGENT_TIMEOUT_S = 1800;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
const SESSIONS_DIR = path.join(AGENT_DIR, "sessions");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

function defaultModelFor(provider: string): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, "models.json"), "utf8"));
    const models = parsed?.providers?.[provider]?.models;
    if (Array.isArray(models) && models.length > 0 && typeof models[0].id === "string") {
      return models[0].id;
    }
  } catch {
    // fall through to undefined
  }
  return undefined;
}

function findSessionFile(sessionId: string): string | undefined {
  let entries: string[];
  try {
    entries = fs.readdirSync(SESSIONS_DIR);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const dir = path.join(SESSIONS_DIR, entry);
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith(".jsonl") && file.includes(sessionId)) {
        return path.join(dir, file);
      }
    }
  }
  return undefined;
}

function readSessionEntries(sessionId: string): any[] {
  const file = findSessionFile(sessionId);
  if (!file) return [];
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return [];
  }
  const entries: any[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      continue;
    }
  }
  return entries;
}

// The agent loop only emits stopReason "stop" when it will not continue; any
// other terminal value (toolUse/length/error/aborted) means more work or a
// failure. A settled session file is the completion signal for a performer pi
// that stays interactive and therefore never exits on its own.
function isSessionSettled(sessionId: string): boolean {
  const entries = readSessionEntries(sessionId);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type !== "message" || entry?.message?.role !== "assistant") continue;
    return entry.message.stopReason === "stop";
  }
  return false;
}

function assistantText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b && b.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
  }
  return "";
}

function extractLastAssistantText(sessionId: string): string {
  let last = "";
  for (const entry of readSessionEntries(sessionId)) {
    if (entry?.type !== "message" || entry?.message?.role !== "assistant") continue;
    const text = assistantText(entry.message);
    if (text.trim()) last = text;
  }
  return last;
}

type PerformerStatus = "completed" | "timedOut" | "aborted" | "crashed";

export default function (pi: ExtensionAPI) {
  // Performers on the engine already holding the card. A restoring handoff
  // drains these before evacuating -- it must not kill a parallel performer's
  // engine mid-run.
  let activePerformers = 0;

  // A handoff session holds one engine loaded for a group of performers. The
  // first performer to target an engine triggers the evacuate->load; later
  // performers for the same engine join the loaded engine instead of racing a
  // second switch, and the last one out triggers the restore. Performers on a
  // joined engine run concurrently -- the serving engine batches them -- so
  // several small-model subagents share one GPU load. Sessions for different
  // engines never overlap: the GPU is either/or and `engine` invocations would
  // race the VRAM gate.
  interface HandoffSession {
    target: string;
    holder: string | undefined;
    users: number;
    waiting: number;
    ready: Promise<void>;
    failure: Error | null;
    closed: boolean;
    done: Promise<void>;
    resolveDone: () => void;
  }
  let session: HandoffSession | null = null;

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

  const findHolder = async (): Promise<string | undefined> => {
    const results = await Promise.all(
      Object.keys(ENGINE_HEALTH).map(async (sub) => ((await probeHealth(sub)) ? sub : undefined)),
    );
    return results.find((s) => s !== undefined);
  };

  const waitForUp = async (sub: string, ctx: ExtensionContext): Promise<boolean> => {
    const startedAt = Date.now();
    let lastNotify = 0;
    while (Date.now() - startedAt < ENGINE_UP_TIMEOUT_MS) {
      if (await probeHealth(sub)) return true;
      const secs = Math.round((Date.now() - startedAt) / 1000);
      if (secs - lastNotify >= 20) {
        lastNotify = secs;
        ctx.ui.notify(`subagent: '${sub}' still loading... ${secs}s`, "info");
      }
      await sleep(2_000);
    }
    return false;
  };

  // Join the open session for `target` or open a new one, waiting out any
  // session for a different engine first (the GPU hosts one engine at a time).
  // Resolves once the engine is up and the caller counts as a user.
  const acquireSession = async (
    target: string,
    holder: string | undefined,
    ctx: ExtensionContext,
  ): Promise<HandoffSession> => {
    for (;;) {
      if (!session) {
        let resolveReady!: () => void;
        let rejectReady!: (e: Error) => void;
        let resolveDone!: () => void;
        const ready = new Promise<void>((res, rej) => {
          resolveReady = res;
          rejectReady = rej;
        });
        const done = new Promise<void>((res) => {
          resolveDone = res;
        });
        const s: HandoffSession = {
          target,
          holder,
          users: 0,
          waiting: 1,
          ready,
          failure: null,
          closed: false,
          done,
          resolveDone,
        };
        ready.catch(() => {});
        session = s;
        ctx.ui.notify(
          `subagent: handing the GPU to '${target}' for the performer(s) (restoring '${holder ?? "?"}' after) ...`,
          "info",
        );
        pi.exec("engine", [target], { timeout: ENGINE_CMD_TIMEOUT_MS })
          .then(async () => {
            if (!(await waitForUp(target, ctx))) {
              throw new Error(`engine '${target}' did not serve within ${ENGINE_UP_TIMEOUT_MS / 1000}s`);
            }
          })
          .then(() => {
            s.waiting--;
            s.users++;
            resolveReady();
          })
          .catch((err: unknown) => {
            s.failure = err instanceof Error ? err : new Error(String(err));
            s.waiting--;
            rejectReady(s.failure);
            if (session === s) session = null;
            resolveDone();
          });
        await ready;
        return s;
      }
      if (session.target === target && !session.closed) {
        session.waiting++;
        try {
          await session.ready;
          session.waiting--;
          session.users++;
          return session;
        } catch (err) {
          session.waiting--;
          throw err;
        }
      }
      await session.done;
    }
  };

  // Drop this performer's claim on the session. The last performer out closes
  // the session and restores the original engine once no performers are left.
  const releaseSession = async (s: HandoffSession, ctx: ExtensionContext): Promise<void> => {
    s.users--;
    if (s.users > 0 || s.waiting > 0 || s.closed) return;
    s.closed = true;
    try {
      if (s.holder && s.holder !== s.target) {
        while (activePerformers > 0) await sleep(1_000);
        ctx.ui.notify(`subagent: restoring '${s.holder}' ...`, "info");
        try {
          await pi.exec("engine", [s.holder], { timeout: ENGINE_CMD_TIMEOUT_MS });
          await waitForUp(s.holder, ctx);
        } catch (err) {
          ctx.ui.notify(
            `subagent: restore of '${s.holder}' failed (${err instanceof Error ? err.message : String(err)}); the engine-switch health gate will self-heal it on the next message`,
            "warning",
          );
        }
      }
    } finally {
      if (session === s) session = null;
      s.resolveDone();
    }
  };

  const killTmux = async (name: string) => {
    try {
      await pi.exec("tmux", ["kill-session", "-t", name], { timeout: 10_000 });
    } catch {
      // already gone
    }
  };

  // Run the performer as a real interactive pi inside a detached tmux session
  // (not headless). The operator can attach, watch, and type into it; this
  // blocks until the subagent's pi exits, then pulls its final answer out of
  // the persisted session file.
  const runPerformerTmux = async (
    provider: string,
    modelId: string,
    task: string,
    timeoutS: number,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<{ output: string; tmuxName: string; sessionId: string; status: PerformerStatus; detail: string }> => {
    const sessionId = crypto.randomUUID();
    const tmuxName = `pi-sub-${sessionId.slice(0, 8)}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sub-"));
    const taskFile = path.join(tmpDir, "task.txt");
    const wrapper = path.join(tmpDir, "wrapper.sh");
    fs.writeFileSync(taskFile, task);
    fs.writeFileSync(
      wrapper,
      "#!/bin/sh\n" +
        `exec pi --provider ${shellQuote(provider)} --model ${shellQuote(modelId)} ` +
        `--name ${shellQuote(`subagent-${tmuxName}`)} --session-id ${shellQuote(sessionId)} -- ` +
        `"$(cat ${shellQuote(taskFile)})"\n`,
    );
    fs.chmodSync(wrapper, 0o755);

    const cwd = process.cwd();
    let launch;
    try {
      launch = await pi.exec("tmux", ["new-session", "-d", "-s", tmuxName, "-c", cwd, wrapper], {
        timeout: 30_000,
      });
    } catch (err) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
    if (launch.code !== 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`failed to start tmux session '${tmuxName}': ${launch.stderr.slice(-500)}`);
    }

    ctx.ui.notify(
      `subagent '${tmuxName}' is live -- attach with: tmux attach -t ${tmuxName} (detach: Ctrl-b d)`,
      "info",
    );

    const startedAt = Date.now();
    let lastNotify = 0;
    let status: PerformerStatus = "completed";
    let detail = "";
    try {
      for (;;) {
        let alive = true;
        try {
          const res = await pi.exec("tmux", ["has-session", "-t", tmuxName], { timeout: 10_000 });
          alive = res.code === 0;
        } catch {
          alive = false;
        }
        if (!alive) {
          status = "crashed";
          detail = "the performer process exited before its session settled";
          break;
        }
        if (isSessionSettled(sessionId)) break;
        if (signal?.aborted) {
          status = "aborted";
          detail = "aborted before completion";
          await killTmux(tmuxName);
          break;
        }
        if (Date.now() - startedAt > timeoutS * 1000) {
          status = "timedOut";
          detail = `timed out after ${timeoutS}s`;
          await killTmux(tmuxName);
          break;
        }
        const secs = Math.round((Date.now() - startedAt) / 1000);
        if (secs - lastNotify >= 30) {
          lastNotify = secs;
          ctx.ui.notify(`subagent '${tmuxName}' running... ${secs}s (attach: tmux attach -t ${tmuxName})`, "info");
        }
        await sleep(2_000);
      }
      // The performer pi stays interactive, so a settled session file means the
      // work is done but the process is still live; retire it so the engine can
      // be handed back.
      await killTmux(tmuxName);
      await sleep(750);
      let output = extractLastAssistantText(sessionId);
      if (!output) {
        await sleep(1_000);
        output = extractLastAssistantText(sessionId);
      }
      return { output, tmuxName, sessionId, status, detail };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  pi.registerTool({
    name: "subagent",
    label: "Subagent (interactive, engine-switching)",
    description:
      "Delegate a self-contained task to an INTERACTIVE subagent running on a SMALL/FAST engine " +
      "(default nemotron-4b) while the main conversation keeps the large model. The subagent runs " +
      "as a real pi in a detached tmux session -- not headless -- so you can attach to it " +
      "(tmux attach -t <name>), watch it work, and send it messages; detach (Ctrl-b d) to hop back " +
      "to this agent. The tool switches the GPU engine to the subagent's engine, waits for the " +
      "subagent to exit, restores the original engine, and returns its final answer. Use for " +
      "mechanical/parallel work that should not burn the big model's context. Subagents on the " +
      "same engine share one GPU handoff and run concurrently (the serving engine batches them); " +
      "subagents on different engines are serialized (one GPU).",
    parameters: Type.Object({
      task: Type.String({ description: "The full, self-contained task for the subagent (it sees only this text)." }),
      engine: Type.Optional(
        Type.String({
          description:
            "Engine sub to run the performer on: ollama | llama | ampere | vendor-iq4nl | " +
            "vendor-q80 | nemotron | nemotron-4b | dory (default nemotron-4b).",
        }),
      ),
      model: Type.Optional(Type.String({ description: "Model id override; default is the first model of the engine's provider." })),
      timeoutSeconds: Type.Optional(
        Type.Number({ description: `Stop the subagent after this many seconds (default ${DEFAULT_SUBAGENT_TIMEOUT_S}).` }),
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

      let holder = await findHolder();
      if (!holder) {
        const parentProvider = ctx.model?.provider;
        const sub = parentProvider
          ? Object.entries(SUB_PROVIDER).find(([, p]) => p === parentProvider)?.[0]
          : undefined;
        holder = sub;
      }

      const finish = (
        performer: { output: string; tmuxName: string; sessionId: string; status: PerformerStatus; detail: string },
        switched: boolean,
      ) => {
        const { output, tmuxName, sessionId, status, detail } = performer;
        const sessionFile = findSessionFile(sessionId) ?? null;
        const text =
          status === "completed"
            ? output.trim() || `(subagent produced no output -- attach with: tmux attach -t ${tmuxName})`
            : [
                `subagent stopped -- ${detail}.`,
                "Execution stopped here. Last captured output:",
                output.trim() || "(none)",
                "",
                `Full transcript: ${sessionFile ?? "unavailable"}`,
                "The performer's tmux session was retired so the engine could be handed back; re-run with a larger timeoutSeconds, or read the transcript to see how far it got.",
              ].join("\n");
        return {
          content: [
            {
              type: "text" as const,
              text,
            },
          ],
          details: {
            engine: target,
            model: modelId,
            switched,
            restored: switched ? holder ?? null : null,
            tmuxSession: tmuxName,
            sessionId,
            status,
            detail,
            attach: `tmux attach -t ${tmuxName}`,
            sessionFile,
          },
        };
      };

      if (holder === target) {
        activePerformers += 1;
        try {
          const performer = await runPerformerTmux(provider, modelId, params.task, timeoutS, signal, ctx);
          return finish(performer, false);
        } finally {
          activePerformers -= 1;
        }
      }

      const s = await acquireSession(target, holder, ctx);
      try {
        const performer = await runPerformerTmux(provider, modelId, params.task, timeoutS, signal, ctx);
        return finish(performer, true);
      } finally {
        await releaseSession(s, ctx);
      }
    },
  });
}