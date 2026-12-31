import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [pkgRoot] = process.argv.slice(2);
if (!pkgRoot) {
    console.error("usage: double-writer-test.mjs <pi-package-root>");
    process.exit(1);
}

const chunksDir = join(pkgRoot, "lib/pi/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks");
const chunkFile = readdirSync(chunksDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => join(chunksDir, name))
    .find((path) => readFileSync(path, "utf8").includes("var SessionManager=class _SessionManager{"));
if (!chunkFile) {
    console.error("no chunk containing SessionManager found");
    process.exit(1);
}

if (!readFileSync(chunkFile, "utf8").includes("withSessionLock")) {
    console.error("package is not patched (no withSessionLock in chunk)");
    process.exit(1);
}

const WORKERS = 4;
const ENTRIES = 30;
const PAYLOAD = "x".repeat(100 * 1024);

const dir = mkdtempSync(join(tmpdir(), "pi-double-writer-"));
const { SessionManager } = await import(pathToFileURL(chunkFile).href);

const owner = SessionManager.create(dir, dir, {});
owner.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }] });
const sessionFile = owner.getSessionFile();

const workerSource = `
import { pathToFileURL } from "node:url";
const [chunkFile, sessionFile, workerIndex, entries, payload] = process.argv.slice(2);
const { SessionManager } = await import(pathToFileURL(chunkFile).href);
const manager = SessionManager.open(sessionFile);
for (let i = 0; i < Number(entries); i++) {
    manager.appendMessage({
        role: "user",
        content: [{ type: "text", text: \`w\${workerIndex}-\${i}-\${payload}\` }],
    });
}
`;
const workerPath = join(dir, "worker.mjs");
writeFileSync(workerPath, workerSource);

const workers = await Promise.all(
    Array.from({ length: WORKERS }, (_, index) =>
        new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [
                workerPath, chunkFile, sessionFile, String(index), String(ENTRIES), PAYLOAD,
            ], { stdio: "inherit", env: { ...process.env, PI_ALLOW_SHARED_SESSION: "1" } });
            child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`worker ${index} exited ${code}`)));
        }),
    ),
);

const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
let malformed = 0;
const seen = new Map();
for (const line of lines) {
    let entry;
    try {
        entry = JSON.parse(line);
    } catch {
        malformed++;
        continue;
    }
    if (entry.type !== "message") continue;
    const text = entry.message?.content?.[0]?.text ?? "";
    const match = /^w(\d+)-(\d+)-/.exec(text);
    if (!match) continue;
    const key = `${match[1]}:${match[2]}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
}

const expected = WORKERS * ENTRIES;
const duplicates = [...seen.entries()].filter(([, count]) => count > 1);
const missing = [];
for (let w = 0; w < WORKERS; w++) {
    for (let i = 0; i < ENTRIES; i++) {
        if (!seen.has(`${w}:${i}`)) missing.push(`${w}:${i}`);
    }
}
const leftoverLocks = readdirSync(dir).filter((name) => name.endsWith(".lock"));

console.log(`lines: ${lines.length}, malformed: ${malformed}, expected entries: ${expected}, seen unique: ${seen.size}`);
console.log(`duplicates: ${duplicates.length}, missing: ${missing.length}, leftover locks: ${leftoverLocks.length}`);

rmSync(dir, { recursive: true, force: true });

if (malformed > 0 || duplicates.length > 0 || missing.length > 0 || leftoverLocks.length > 0) {
    console.error("FAIL");
    process.exit(1);
}
console.log("PASS");