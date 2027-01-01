// Stands in for the model behind the real Copilot CLI: runs three 20-second waits when asked, otherwise answers at once.
import http from 'node:http'; import fs from 'node:fs';
const T=c=>typeof c==='string'?c:(c??[]).map(p=>p.text??'').join('\n');
http.createServer(async(q,r)=>{let s='';for await(const c of q)s+=c;const b=s?JSON.parse(s):{};
 if(!b.messages){r.end('{"data":[]}');return}
 const i=b.messages.findLastIndex(m=>m.role==='user'),u=T(b.messages[i].content),n=b.messages.slice(i).filter(m=>m.role==='tool').length;
 const tools=(b.tools??[]).map(t=>t.function?.name);const sh=tools.find(t=>/^(bash|powershell)$/.test(t));
 fs.appendFileSync(process.argv[2],new Date().toTimeString().slice(0,8)+` tools=${tools.length} results=${n} last=${u.replace(/\s+/g,' ').slice(0,230)}\n`);
 const call=/three times/.test(u)&&sh&&n<3;
 const d=call?{role:'assistant',tool_calls:[{index:0,id:'c'+Date.now(),type:'function',function:{name:sh,arguments:JSON.stringify({command:`Start-Sleep 20 # ${n}`,description:'Wait 20 seconds'})}}]}:{role:'assistant',content:/hello from main-pc/.test(u)?'RECEIVED from main-pc':/three times/.test(u)?'DONE':'OK'};
 const base={id:'c1',object:'chat.completion.chunk',created:1,model:b.model},f=call?'tool_calls':'stop',usage={prompt_tokens:1,completion_tokens:1,total_tokens:2};
 if(!b.stream)return r.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message:{content:null,...d},finish_reason:f}],usage}));
 r.writeHead(200,{'Content-Type':'text/event-stream'});for(const e of [{...base,choices:[{index:0,delta:d,finish_reason:null}]},{...base,choices:[{index:0,delta:{},finish_reason:f}],usage}])r.write(`data: ${JSON.stringify(e)}\n\n`);r.end('data: [DONE]\n\n');
}).listen(18999,'127.0.0.1');
