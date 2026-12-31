import { createRequire } from "node:module";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const [chunksDir] = process.argv.slice(2);
if (!chunksDir) {
    console.error("usage: session-guard.mjs <bundle-chunks-dir>");
    process.exit(1);
}

const NL = "\n";
const marker = "var SessionManager=class _SessionManager{";

const candidates = readdirSync(chunksDir)
    .filter((name) => name.endsWith(".js"))
    .map((name) => join(chunksDir, name))
    .filter((path) => readFileSync(path, "utf8").includes(marker));

if (candidates.length !== 1) {
    console.error(`expected exactly one chunk containing ${marker}, found ${candidates.length}`);
    process.exit(1);
}

const target = candidates[0];
const require = createRequire(target);
try {
    require.resolve("proper-lockfile");
} catch {
    console.error("proper-lockfile is not resolvable from the bundle; refusing to patch");
    process.exit(1);
}

let src = readFileSync(target, "utf8");

if (src.includes("withSessionLock")) {
    console.error("chunk already contains withSessionLock; refusing to double-patch");
    process.exit(1);
}

function replaceOnce(from, to) {
    const count = src.split(from).length - 1;
    if (count !== 1) {
        console.error(`anchor matched ${count} times (expected 1), upstream likely drifted:`);
        console.error(from.slice(0, 120));
        process.exit(1);
    }
    src = src.replace(from, to);
}

const guard = "withSessionLock(this.sessionFile,";

replaceOnce(
    `_rewriteFile(){if(!this.persist||!this.sessionFile)return;let fd=openSync(this.sessionFile,"w");try{for(let entry of this.fileEntries)writeFileSync3(fd,\`\${JSON.stringify(entry)}${NL}\`)}finally{closeSync(fd)}}`,
    `_rewriteFile(){if(!this.persist||!this.sessionFile)return;${guard}()=>{let fd=openSync(this.sessionFile,"w");try{for(let entry of this.fileEntries)writeFileSync3(fd,\`\${JSON.stringify(entry)}${NL}\`)}finally{closeSync(fd)}})}`,
);

replaceOnce(
    `if(this.flushed)appendFileSync(this.sessionFile,\`\${JSON.stringify(entry)}${NL}\`);else{`,
    `if(this.flushed)${guard}()=>appendFileSync(this.sessionFile,\`\${JSON.stringify(entry)}${NL}\`));else{`,
);

replaceOnce(
    `if(!this._hasConversation())return;let fd=openSync(this.sessionFile,"wx");try{for(let e of this.fileEntries)writeFileSync3(fd,\`\${JSON.stringify(e)}${NL}\`)}finally{closeSync(fd)}this.flushed=!0`,
    `if(!this._hasConversation())return;${guard}()=>{let fd=openSync(this.sessionFile,"wx");try{for(let e of this.fileEntries)writeFileSync3(fd,\`\${JSON.stringify(e)}${NL}\`)}finally{closeSync(fd)}this.flushed=!0})`,
);

const insertion =
    'import{rmSync as rmStaleSessionLock}from"fs";\n' +
    'import lockfile from "proper-lockfile";\n' +
    "function sleepSync(ms){Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms)}\n" +
    "function withSessionLock(sessionFile,fn){\n" +
    "    for(let attempt=0;attempt<3000;attempt++){\n" +
    "        let release;\n" +
    "        try{\n" +
    '            release=lockfile.lockSync(sessionFile,{realpath:!1,stale:6e4});\n' +
    "        }\n" +
    "        catch(error){\n" +
    '            if(error.code==="CompromisedError"){\n' +
    '                try{rmStaleSessionLock(`${sessionFile}.lock`,{recursive:!0,force:!0})}catch{}\n' +
    "                continue;\n" +
    "            }\n" +
    '            if(error.code==="ELOCKED"){sleepSync(20);continue}\n' +
    '            throw new Error(`pi session guard: cannot lock ${sessionFile}: ${error.message}`);\n' +
    "        }\n" +
    "        try{\n" +
    "            return fn();\n" +
    "        }\n" +
    "        finally{\n" +
    "            try{release()}catch{}\n" +
    "        }\n" +
    "    }\n" +
    '    throw new Error(`pi session guard: timed out waiting for session lock: ${sessionFile}`);\n' +
    "}\n";

src = src.replace(marker, insertion + marker);

writeFileSync(target, src);
console.log(`patched ${target}`);