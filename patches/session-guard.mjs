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
    `if(!this._hasConversation())return;${guard}()=>{let fd=openSync(this.sessionFile,"wx");try{for(let e of this.fileEntries)writeFileSync3(fd,\`\${JSON.stringify(e)}${NL}\`)}finally{closeSync(fd)}this.flushed=!0,registerSessionOwnership(this.sessionFile)})`,
);

replaceOnce(
    `_setSessionFile(sessionFile,preloadedFileEntries){if(this.sessionFile=resolvePath(sessionFile),existsSync6(this.sessionFile)){`,
    `_setSessionFile(sessionFile,preloadedFileEntries){if(this.sessionFile=resolvePath(sessionFile),assertSessionNotHeld(this.sessionFile),registerSessionOwnership(this.sessionFile),existsSync6(this.sessionFile)){`,
);

const insertion =
    'import{rmSync as rmStaleSessionLock,readFileSync as readSessionGuardFile}from"fs";\n' +
    'import{tmpdir as sessionGuardTmpdir}from"os";\n' +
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
    "}\n" +
    "function sessionOwnerDir(){\n" +
    "    const uid=typeof process.getuid===\"function\"?process.getuid():0;\n" +
    "    return join6(sessionGuardTmpdir(),`pi-session-owners-${uid}`);\n" +
    "}\n" +
    "function processStartIdentity(pid){\n" +
    "    try{\n" +
    "        const stat=readSessionGuardFile(`/proc/${pid}/stat`,\"utf8\");\n" +
    "        const rest=stat.slice(stat.lastIndexOf(\")\")+2).split(\" \");\n" +
    "        return rest[19]??\"\";\n" +
    "    }catch{return null}\n" +
    "}\n" +
    "function processAlive(pid){\n" +
    "    try{process.kill(pid,0);return true}catch{return false}\n" +
    "}\n" +
    "function liveSessionOwners(){\n" +
    "    const dir=sessionOwnerDir();\n" +
    "    let names=[];\n" +
    "    try{names=readdirSync3(dir)}catch{return []}\n" +
    "    const owners=[];\n" +
    "    for(const name of names){\n" +
    "        if(!name.endsWith(\".json\"))continue;\n" +
    "        const recordPath=join6(dir,name);\n" +
    "        let record;\n" +
    "        try{record=JSON.parse(readSessionGuardFile(recordPath,\"utf8\"))}catch{\n" +
    "            try{rmStaleSessionLock(recordPath,{force:!0})}catch{}\n" +
    "            continue;\n" +
    "        }\n" +
    "        if(typeof record.pid!==\"number\"){\n" +
    "            try{rmStaleSessionLock(recordPath,{force:!0})}catch{}\n" +
    "            continue;\n" +
    "        }\n" +
    "        if(!processAlive(record.pid)){\n" +
    "            try{rmStaleSessionLock(recordPath,{force:!0})}catch{}\n" +
    "            continue;\n" +
    "        }\n" +
    "        if(record.pid!==process.pid&&typeof record.start===\"string\"&&record.start!=='\"\"'){\n" +
    "            const actual=processStartIdentity(record.pid);\n" +
    "            if(actual!==null&&actual!==record.start){\n" +
    "                try{rmStaleSessionLock(recordPath,{force:!0})}catch{}\n" +
    "                continue;\n" +
    "            }\n" +
    "        }\n" +
    "        owners.push(record);\n" +
    "    }\n" +
    "    return owners;\n" +
    "}\n" +
    "function assertSessionNotHeld(sessionFile){\n" +
    "    if(process.env.PI_ALLOW_SHARED_SESSION===\"1\")return;\n" +
    "    for(const record of liveSessionOwners()){\n" +
    "        if(record.pid===process.pid)continue;\n" +
    "        if(Array.isArray(record.sessions)&&record.sessions.includes(sessionFile)){\n" +
    "            throw new Error(`pi session guard: session ${sessionFile} is held by live process ${record.pid}; refusing a second writer. Set PI_ALLOW_SHARED_SESSION=1 to override.`);\n" +
    "        }\n" +
    "    }\n" +
    "}\n" +
    "function registerSessionOwnership(sessionFile){\n" +
    "    const dir=sessionOwnerDir();\n" +
    "    try{mkdirSync3(dir,{recursive:!0})}catch{}\n" +
    "    const recordPath=join6(dir,`${process.pid}.json`);\n" +
    "    let sessions=[];\n" +
    "    try{\n" +
    "        const record=JSON.parse(readSessionGuardFile(recordPath,\"utf8\"));\n" +
    "        if(Array.isArray(record.sessions))sessions=record.sessions;\n" +
    "    }catch{}\n" +
    "    if(!sessions.includes(sessionFile))sessions.push(sessionFile);\n" +
    "    const start=processStartIdentity(process.pid);\n" +
    "    writeFileSync3(recordPath,JSON.stringify({pid:process.pid,start:start??\"\",sessions}));\n" +
    "}\n" +
    "process.on(\"exit\",()=>{\n" +
    "    try{rmStaleSessionLock(join6(sessionOwnerDir(),`${process.pid}.json`),{force:!0})}catch{}\n" +
    "});\n";

src = src.replace(marker, insertion + marker);

writeFileSync(target, src);
console.log(`patched ${target}`);