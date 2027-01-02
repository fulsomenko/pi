import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { mkdtempSync, rmSync, cpSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";

const [pkgRoot, extIndexArg] = process.argv.slice(2);
if (!pkgRoot) {
    console.error("usage: subagent-failure-test.mjs <pi-package-root> [extension-index.ts]");
    process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const extIndex = extIndexArg || join(here, "..", "extensions", "simple_subagent", "src", "index.ts");
const nm = join(pkgRoot, "lib", "pi", "node_modules");

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-sub-fail-agent-"));
const buildDir = mkdtempSync(join(tmpdir(), "pi-sub-fail-build-"));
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

const enginesUp = new Set(["vendor-q80"]);
let registeredTool = null;

const mockPi = {
    exec: async (cmd, args = []) => {
        if (cmd === "ssh") {
            const curl = args[args.length - 1] || "";
            const m = curl.match(/127\.0\.0\.1:(\d+)/);
            const sub = m ? SUB_BY_PORT[m[1]] : undefined;
            const up = Boolean(sub) && enginesUp.has(sub);
            return { code: up ? 0 : 1, stdout: up ? "200" : "000", stderr: "" };
        }
        if (cmd === "engine") {
            enginesUp.clear();
            enginesUp.add(args[0]);
            return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "tmux" && args[0] === "has-session") {
            return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
    },
    registerTool: (tool) => {
        registeredTool = tool;
    },
};

const mockCtx = { ui: { notify: () => {} }, model: { provider: "llamampere-q80" } };
registerExtension(mockPi);

// A performer whose tmux session stays alive but whose session file never
// settles (no pi writing to it) -- exactly a long compile that blows the
// timeout. timeoutSeconds is tiny so the test finishes fast.
const result = await registeredTool.execute(
    "id1",
    { task: "compile the world", model: "dory-test", engine: "dory", timeoutSeconds: 1 },
    undefined,
    undefined,
    mockCtx,
);

const text = (result.content && result.content[0] && result.content[0].text) || "";
const status = result.details && result.details.status;

console.log("status:", status);
console.log("report:\n" + text);

let ok = true;
if (status !== "timedOut") {
    console.error(`FAIL: expected status 'timedOut', got '${status}'`);
    ok = false;
}
if (!text.includes("subagent stopped")) {
    console.error("FAIL: report does not announce the stop");
    ok = false;
}
if (!text.includes("timed out after 1s")) {
    console.error("FAIL: report does not state the timeout");
    ok = false;
}
if (!text.includes("Last captured output")) {
    console.error("FAIL: report does not include the stopped-execution section");
    ok = false;
}
if (!/Full transcript:/.test(text)) {
    console.error("FAIL: report does not point at the transcript");
    ok = false;
}

try {
    rmSync(process.env.PI_CODING_AGENT_DIR, { recursive: true, force: true });
    rmSync(buildDir, { recursive: true, force: true });
} catch {}

console.log(ok ? "PASS" : "FAIL");
process.exit(ok ? 0 : 1);