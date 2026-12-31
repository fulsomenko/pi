import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [pkgRoot] = process.argv.slice(2);
if (!pkgRoot) {
    console.error("usage: ownership-guard-test.mjs <pi-package-root>");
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
const chunkSource = readFileSync(chunkFile, "utf8");
for (const marker of ["assertSessionNotHeld", "registerSessionOwnership"]) {
    if (!chunkSource.includes(marker)) {
        console.error(`package is not patched with the ownership guard (no ${marker})`);
        process.exit(1);
    }
}

const dir = mkdtempSync(join(tmpdir(), "pi-owner-guard-"));
const ownerDir = join(tmpdir(), `pi-session-owners-${typeof process.getuid === "function" ? process.getuid() : 0}`);
const { SessionManager } = await import(pathToFileURL(chunkFile).href);

const owner = SessionManager.create(dir, dir, {});
owner.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }] });
const sessionFile = owner.getSessionFile();

if (!existsSync(join(ownerDir, `${process.pid}.json`))) {
    console.error("FAIL: opening the session did not register ownership");
    process.exit(1);
}

const childSource = `
import { pathToFileURL } from "node:url";
const [chunkFile, sessionFile] = process.argv.slice(2);
const { SessionManager } = await import(pathToFileURL(chunkFile).href);
SessionManager.open(sessionFile);
console.log("opened");
`;
const childPath = join(dir, "child.mjs");
writeFileSync(childPath, childSource);

const refused = spawnSync(process.execPath, [childPath, chunkFile, sessionFile], { encoding: "utf8" });
const refusedOk = refused.status !== 0 && /held by live process/.test(refused.stderr);

const allowed = spawnSync(process.execPath, [childPath, chunkFile, sessionFile], {
    encoding: "utf8",
    env: { ...process.env, PI_ALLOW_SHARED_SESSION: "1" },
});
const allowedOk = allowed.status === 0 && allowed.stdout.includes("opened");

try { rmSync(join(ownerDir, `${process.pid}.json`), { force: true }); } catch {}
const pidMax = parseInt(readFileSync("/proc/sys/kernel/pid_max", "utf8"), 10);
const deadPid = pidMax + 1000;
const staleRecord = join(ownerDir, `${deadPid}.json`);
writeFileSync(staleRecord, JSON.stringify({ pid: deadPid, start: "", sessions: [sessionFile] }));
const afterStale = spawnSync(process.execPath, [childPath, chunkFile, sessionFile], { encoding: "utf8" });
const staleOk = afterStale.status === 0 && !existsSync(staleRecord);

rmSync(dir, { recursive: true, force: true });
try { rmSync(join(ownerDir, `${process.pid}.json`), { force: true }); } catch {}

console.log(`refused: ${refusedOk}, override-allowed: ${allowedOk}, stale-cleared-and-ignored: ${staleOk}`);
if (!refusedOk || !allowedOk || !staleOk) {
    console.error("FAIL");
    console.error("refused stderr:", refused.stderr.slice(0, 300));
    console.error("allowed stderr:", allowed.stderr.slice(0, 300));
    console.error("stale stderr:", afterStale.stderr.slice(0, 300));
    process.exit(1);
}
console.log("PASS");