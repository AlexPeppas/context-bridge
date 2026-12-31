import fs from 'node:fs';import http from 'node:http';let n=0;
http.createServer(async(q,s)=>{let raw='';for await(const c of q)raw+=c;const b=raw?JSON.parse(raw):{};
 if(!b.messages)return s.writeHead(200,{'Content-Type':'application/json'}).end('{"data":[]}');
 fs.appendFileSync(process.env.REQ,JSON.stringify(b.messages)+'\n');fs.writeFileSync(process.env.REQ+'.tools',JSON.stringify(b.tools?.map(t=>t.function?.name)));
 const steps=JSON.parse(process.env.STEPS);const step=steps[b.messages.filter(m=>m.role==='tool').length];
 const delta=step&&b.tools?.length?{role:'assistant',tool_calls:[{index:0,id:'c'+n++,type:'function',function:{name:step[0],arguments:JSON.stringify(step[1])}}]}:{role:'assistant',content:'Finished.'};
 const f=delta.tool_calls?'tool_calls':'stop',base={id:'c1',object:'chat.completion.chunk',created:1,model:b.model},usage={prompt_tokens:1,completion_tokens:1,total_tokens:2};
 if(!b.stream)return s.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message:{content:null,...delta},finish_reason:f}],usage}));
 s.writeHead(200,{'Content-Type':'text/event-stream'});for(const e of[{...base,choices:[{index:0,delta,finish_reason:null}]},{...base,choices:[{index:0,delta:{},finish_reason:f}],usage}])s.write(`data: ${JSON.stringify(e)}\n\n`);s.end('data: [DONE]\n\n')}).listen(18999,'127.0.0.1');
