// node run.mjs <repo> <bridge program> <marketplace source>
import {spawn,spawnSync} from 'node:child_process';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
const [repo,prog,source]=process.argv.slice(2);const W=process.platform==='win32';
const t=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'pl ')));const home=path.join(t,'home'),work=path.join(t,'work');fs.mkdirSync(home);fs.mkdirSync(work);
const env={...process.env,CONTEXT_BRIDGE_HOME:path.join(t,'hub'),REQ:path.join(t,'req.jsonl'),NO_PROXY:'127.0.0.1',no_proxy:'127.0.0.1',HOME:home,USERPROFILE:home,HOMEDRIVE:home.slice(0,2),HOMEPATH:home.slice(2)};
const b=(...a)=>{const r=spawnSync(prog,a,{env,encoding:'utf8'});if(r.status)throw Error(r.stderr);return r.stdout};
const market=path.join(t,'market');for(const d of ['.github/plugin','plugins'])fs.cpSync(path.join(repo,d),path.join(market,d),{recursive:true});
const main=JSON.parse(b('init','--json')),box=JSON.parse(b('add-machine','box','--json'));
const hub=spawn(prog,['hub'],{env}),model=spawn(process.execPath,[path.join(import.meta.dirname,'model.mjs')],{env,stdio:'inherit'});
await new Promise(r=>setTimeout(r,2500));
// What install.ps1 leaves behind, without the personal hooks file: only the plugin can produce notices.
fs.mkdirSync(path.join(home,'.context-bridge'));fs.writeFileSync(path.join(home,'.context-bridge','curl.txt'),`header = "Authorization: Bearer ${box.token}"\nsilent\nnoproxy = "127.0.0.1"\n`);
const cop=(line,cwd=work)=>{const r=spawnSync(W?'cmd':'sh',[W?'/c':'-c','copilot '+line],{cwd,encoding:'utf8',timeout:90000,env:{...env,COPILOT_PROVIDER_BASE_URL:'http://127.0.0.1:18999/v1',COPILOT_MODEL:'x',COPILOT_AUTO_UPDATE:'false'}});return `${r.status} ${r.stdout}${r.stderr}`.trim()};
console.log(cop('--version'));console.log(cop('plugin marketplace add '+(source??'.'),market));console.log(cop('plugin install context-bridge@context-bridge'));console.log(cop('plugin list'));
const send=(name,args)=>fetch('http://127.0.0.1:8787/mcp',{method:'POST',headers:{Authorization:`Bearer ${main.token}`,Accept:'application/json, text/event-stream','Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
const file=path.join(market,'plugins','context-bridge','com.github.copilot','hooks','hooks.json');
const all=JSON.parse(fs.readFileSync(file,'utf8'));let bad=0;
const run=(label,want)=>{fs.rmSync(env.REQ,{force:true});const o=cop('-p zebrafish-latency --allow-all-tools');const q=fs.existsSync(env.REQ)?fs.readFileSync(env.REQ,'utf8'):'';const ok=q.includes(want);if(!ok)bad++;console.log(label,ok?'REACHED THE MODEL':'MISSING',ok?'':o)};
for(const ev of Object.keys(all.hooks)){await send('send_message',{to:'box',text:`WALRUS-${ev}`});fs.writeFileSync(file,JSON.stringify({version:1,hooks:{[ev]:all.hooks[ev]}}));run(ev,`WALRUS-${ev}`)}
fs.writeFileSync(file,JSON.stringify(all));
await send('publish_finding',{title:'zebrafish latency cause',body:'x'});run('notice then hint source','zebrafish latency cause');run('hint or recent','zebrafish latency cause');
console.log(b('log').split('\n').filter(l=>/notice|recent|hint/.test(l)).join('\n'));hub.kill();model.kill();console.log(bad?'FAILED':'ALL GOOD');process.exit(bad);
