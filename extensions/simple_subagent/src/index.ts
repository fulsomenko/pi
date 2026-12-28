import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";

// A pi extension is a default-exported factory that receives the ExtensionAPI
// (NOT a class extending it). Loaded at runtime by pi via jiti, no build step.
//
// simple_subagent: registers a `subagent` tool that runs a one-shot headless
// pi session (`pi -p --no-session`) with a task prompt and returns its reply.
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "subagent",
    label: "Subagent (one-shot)",
    description:
      "Delegate a self-contained task to a one-shot subagent (a headless pi session with no history). " +
      "The subagent sees only the task text you pass. Use for research or side tasks that should not " +
      "pollute the current conversation.",
    parameters: Type.Object({
      task: Type.String({ description: "The full, self-contained task for the subagent." }),
      timeoutSeconds: Type.Optional(
        Type.Number({ description: "Kill the subagent after this many seconds (default 300)." }),
      ),
    }),
    async execute(
      _toolCallId,
      params: { task: string; timeoutSeconds?: number },
      _signal,
      _onUpdate,
      _ctx,
    ) {
      const timeoutMs = (params.timeoutSeconds ?? 300) * 1000;
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn("pi", ["-p", "--no-session", params.task], {
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`subagent timed out after ${timeoutMs / 1000}s`));
        }, timeoutMs);
        child.stdout.on("data", (d: Buffer) => { stdout += d; });
        child.stderr.on("data", (d: Buffer) => { stderr += d; });
        child.on("error", (err) => { clearTimeout(timer); reject(err); });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve(stdout);
          else reject(new Error(`subagent exited with code ${code}: ${stderr.slice(-2000)}`));
        });
      });
      return {
        content: [{ type: "text" as const, text: output.trim() || "(subagent produced no output)" }],
        details: {},
      };
    },
  });
}