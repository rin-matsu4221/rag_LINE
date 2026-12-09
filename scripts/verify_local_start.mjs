import { spawn } from "node:child_process";
import net from "node:net";
import { resolve } from "node:path";
const root = process.cwd(), children = [];
async function free(port) { const s=net.createServer(); await new Promise((ok,no)=>s.once("error",no).listen(port,"127.0.0.1",ok)); await new Promise(ok=>s.close(ok)); }
await free(3100); await free(8100);
function launch(executable,args,cwd=root) { const c=spawn(executable,args,{cwd,windowsHide:true,stdio:"ignore",env:{...process.env,NEXT_TELEMETRY_DISABLED:"1"}});children.push(c);c.on("error",()=>{});return c; }
async function ready(url) { const end=Date.now()+30000;while(Date.now()<end){try{const r=await fetch(url,{signal:AbortSignal.timeout(1000)});if(r.ok)return;}catch{}await new Promise(ok=>setTimeout(ok,200));}throw new Error("LOCAL_START_TIMEOUT"); }
try {
  launch(process.execPath,[resolve(root,"node_modules/next/dist/bin/next"),"start","--hostname","127.0.0.1","--port","3100"],resolve(root,"apps/web"));
  launch(resolve(root,process.platform==="win32"?".venv/Scripts/python.exe":".venv/bin/python"),["scripts/serve_rag.py"]);
  await Promise.all([ready("http://127.0.0.1:3100/api/health"),ready("http://127.0.0.1:8100/health/live")]);
  const home=await fetch("http://127.0.0.1:3100/");if(home.status!==200||!(await home.text()).includes("LINE"))throw new Error("HOME_FAILED");
  const liff=await fetch("http://127.0.0.1:3100/liff");if(liff.status!==200)throw new Error("LIFF_PAGE_FAILED");
  const invalid=await fetch("http://127.0.0.1:3100/api/line/webhook",{method:"POST",headers:{"Content-Type":"application/json","x-line-signature":"invalid"},body:"{}"});if(invalid.status!==401)throw new Error("UNSIGNED_WEBHOOK_NOT_REJECTED");
  const rag=await fetch("http://127.0.0.1:8100/v1/rag",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"});if(![401,503].includes(rag.status))throw new Error("UNAUTHENTICATED_RAG_NOT_REJECTED");
  console.log("LOCAL_HTTP_SMOKE_PASSED: Next3100/FastAPI8100,home,LIFF shell,signature/auth rejection; no external credentials or DB used");
} finally {
  await Promise.all(children.filter(c=>c.pid&&c.exitCode===null).map(c=>new Promise(ok=>{
    if(process.platform==="win32"){const killer=spawn("taskkill.exe",["/PID",String(c.pid),"/T","/F"],{windowsHide:true,stdio:"ignore"});killer.on("exit",ok);killer.on("error",ok);}else{c.once("exit",ok);c.kill("SIGTERM");}
  })));
}
