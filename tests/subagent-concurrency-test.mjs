import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { mkdtempSync, rmSync, cpSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";

const [pkgRoot, extIndexArg] = process.argv.slice(2);
if (!pkgRoot) {
    console.error("usage: subagent-concurrency-test.mjs <pi-package-root> [extension-index.ts]");
    process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const extIndex = extIndexArg || join(here, "..", "extensions", "simple_subagent", "src", "index.ts");
const nm = join(pkgRoot, "lib", "pi", "node_modules");

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-sub-test-agent-"));

// Load the extension from a scratch dir whose node_modules points at the pi
// package's, so jiti resolves the extension's deps via normal node resolution.
const buildDir = mkdtempSync(join(tmpdir(), "pi-sub-test-build-"));
symlinkSync(nm, join(buildDir, "node_modules"));
const stagedIndex = join(buildDir, "index.ts");
cpSync(extIndex, stagedIndex);

const { createJiti } = await import(pathToFileURL(join(nm, "jiti", "lib", "jiti.mjs")).href);
const jiti = createJiti(import.meta.url);
const mod = await jiti.import(stagedIndex);
const registerExtension = mod.default;

const SUB_BY_PORT = {
    "18080": "llama",
    "18082": "ampere",
    "18084": "vendor-iq4nl",
    "18086": "vendor-q80",
    "18088": "nemotron",
    "18090": "nemotron-4b",
    "18092": "dory",
    "11437": "ollama",
};

const execLog = [];
const tasksBySession = new Map();
const enginesUp = new Set(["vendor-q80"]);
let engineGate = null;
let releaseEngine = null;
let registeredTool = null;

const mockPi = {
    exec: async (cmd, args = []) => {
        execLog.push([cmd, ...args].join(" "));
        if (cmd === "ssh") {
            const curl = args[args.length - 1] || "";
            const m = curl.match(/127\.0\.0\.1:(\d+)/);
            const sub = m ? SUB_BY_PORT[m[1]] : undefined;
            const up = Boolean(sub) && enginesUp.has(sub);
            return { code: up ? 0 : 1, stdout: up ? "200" : "000", stderr: "" };
        }
        if (cmd === "engine") {
            if (engineGate) await engineGate;
            enginesUp.clear();
            enginesUp.add(args[0]);
            return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "tmux" && args[0] === "new-session") {
            const wrapperPath = args[args.length - 1];
            try {
                tasksBySession.set(args[3], readFileSync(join(dirname(wrapperPath), "task.txt"), "utf8"));
            } catch {}
            return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "tmux" && args[0] === "has-session") {
            return { code: 1, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
    },
    registerTool: (tool) => {
        registeredTool = tool;
    },
};

const notifications = [];
const mockCtx = {
    ui: { notify: (msg) => notifications.push(msg) },
    model: { provider: "llamampere-q80" },
};

registerExtension(mockPi);
if (!registeredTool) {
    console.error("FAIL: extension did not register a tool");
    process.exit(1);
}

engineGate = new Promise((res) => {
    releaseEngine = res;
});

const pA = registeredTool.execute("idA", { task: "task-alpha: summarize the logs", model: "dory-test", engine: "dory" }, undefined, undefined, mockCtx);
const pB = registeredTool.execute("idB", { task: "task-beta: count the files", model: "dory-test", engine: "dory" }, undefined, undefined, mockCtx);

await new Promise((r) => setTimeout(r, 200));
releaseEngine();

const [resA, resB] = await Promise.all([pA, pB]);

const engineCalls = execLog.filter((c) => c.startsWith("engine "));
const dorySwitches = engineCalls.filter((c) => c === "engine dory").length;
const q80Restores = engineCalls.filter((c) => c === "engine vendor-q80").length;
const newSessions = execLog.filter((c) => c.startsWith("tmux new-session")).length;

console.log("engine calls:", JSON.stringify(engineCalls));
console.log("performers started:", newSessions);
console.log("tasks delivered:", JSON.stringify([...tasksBySession.values()]));

let ok = true;
if (dorySwitches !== 1) {
    console.error(`FAIL: expected exactly 1 'engine dory' handoff, got ${dorySwitches}`);
    ok = false;
}
if (q80Restores !== 1) {
    console.error(`FAIL: expected exactly 1 'engine vendor-q80' restore, got ${q80Restores}`);
    ok = false;
}
if (newSessions !== 2) {
    console.error(`FAIL: expected 2 performers, got ${newSessions}`);
    ok = false;
}
if (!resA || !resB || !Array.isArray(resA.content) || !Array.isArray(resB.content)) {
    console.error("FAIL: a subagent did not return a well-formed result");
    ok = false;
}
const delivered = new Set(tasksBySession.values());
if (delivered.size !== 2 || !delivered.has("task-alpha: summarize the logs") || !delivered.has("task-beta: count the files")) {
    console.error(`FAIL: expected both distinct tasks delivered, got ${JSON.stringify([...delivered])}`);
    ok = false;
}

const newSessionIdx = execLog.map((c, i) => (c.startsWith("tmux new-session") ? i : -1)).filter((i) => i >= 0);
const restoreIdx = execLog.indexOf("engine vendor-q80");
if (restoreIdx < 0 || newSessionIdx.length !== 2 || newSessionIdx.some((i) => i > restoreIdx)) {
    console.error(`FAIL: restore must come after both workers start (restoreIdx=${restoreIdx}, newSessions=${JSON.stringify(newSessionIdx)})`);
    ok = false;
}

console.log("\noperator notifications, in order:");
for (const n of notifications) console.log("  -", n);

try {
    rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true });
    rmSync(buildDir, { recursive: true, force: true });
} catch {}

console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);