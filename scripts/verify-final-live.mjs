import { spawn } from "node:child_process";
import net from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const check=net.createServer();
await new Promise((ok,no)=>check.once("error",no).listen(8100,"127.0.0.1",ok));
await new Promise(ok=>check.close(ok));
const python=spawn(resolve(".venv/Scripts/python.exe"),["scripts/serve_rag.py"],{windowsHide:true,stdio:"ignore"});
let child;
try {
  let ready=false;
  for(let i=0;i<90;i++) {
    if(python.exitCode!==null)throw Error("LOCAL_RAG_START_FAILED");
    try {if((await fetch("http://127.0.0.1:8100/health/live",{signal:AbortSignal.timeout(1000)})).ok){ready=true;break;}}catch{}
    await delay(500);
  }
  if(!ready)throw Error("LOCAL_RAG_START_TIMEOUT");
  child=spawn(process.execPath,["--import","tsx","--env-file-if-exists=.env","scripts/verify-final-live.ts",...process.argv.slice(2)],{windowsHide:true,stdio:["ignore","inherit","inherit"]});
  const code=await new Promise((ok,no)=>{child.once("error",no);child.once("exit",ok);});
  process.exitCode=code??1;
}catch {console.error("FINAL_LIVE_CHECK_LAUNCH_FAILED");process.exitCode=1;}
finally {if(child&&child.exitCode===null)child.kill();if(python.exitCode===null)python.kill();}
