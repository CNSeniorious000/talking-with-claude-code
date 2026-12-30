import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const failure=(code,message)=>Object.assign(new Error(message),{code});
// Unix 由 Bun 直接收发；Windows 的独立 named pipe 不能直接接收 SendMessage 回信，因此用原生 CC peer 处理认证和收发。
// mod 只把 SDK 输入转成发送请求，回信交给 Bun，不启动模型推理。
export async function startPeer(directory,row,validate,{name,onReply,onReceipt}={}){
  const executable=Bun.which(process.platform==='win32'?'claude.exe':'claude');
  if(!executable)throw failure('peer_unavailable','Claude Code CLI is required for native messaging');
  const windows=process.platform==='win32'?await import('./windows.mjs'):null;
  const id=randomUUID(),cwd=mkdtempSync(join(directory,'peer-')),target='uds:'+row.messagingSocketPath,root=dirname(dirname(row.registryFile));
  const env={...process.env,CLAUDE_CONFIG_DIR:root,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',ANTHROPIC_BASE_URL:'http://127.0.0.1:0',ANTHROPIC_API_KEY:'offline'};
  for(const key of Object.keys(env))if(/^(CLAUDECODE|CLAUDE_CODE_(SESSION_ID|MESSAGING_.*|OAUTH_TOKEN|PLUGIN_DIRS|ENTRYPOINT|USE_.*)|ANTHROPIC_(?!BASE_URL$|API_KEY$).*)$/i.test(key))delete env[key];
  writeFileSync(join(cwd,'peer.json'),JSON.stringify({id,target}),{flag:'wx'});
  const args=['-p','--session-id',id,'--input-format','stream-json','--output-format','stream-json','--verbose','--no-session-persistence','--strict-mcp-config','--permission-mode','default','--tools','SendMessage','--name',name||'External agent','--plugin-dir',join(import.meta.dir,'peer')];
  const child=spawn(executable,args,{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const ready=Promise.withResolvers(),done=Promise.withResolvers(),exit=Promise.withResolvers(),ids=new Map(),early=new Map();
  let seq=1,watcher,timer,pending,stopping=false;
  function stop(error){
    if(stopping)return;stopping=true;
    ready.reject(error);pending?.reject(failure('outcome_unknown','Peer stopped during submission'));
    done.resolve({status:'inbox_error',message:error.message});
  }
  child.on('error',stop);child.stdin.on('error',stop);
  child.on('close',code=>{exit.resolve();stop(failure('peer_unavailable',`Claude Code messaging peer exited (${code})`))});
  function receipt({native,status,reason}){
    const messageId=ids.get(native);
    if(!messageId){if(pending)early.set(native,[...early.get(native)||[],{native,status,reason}]);return}
    const value={messageId,status,reason,receivedAt:new Date().toISOString()},terminal=onReceipt?.(value);
    if(terminal)done.resolve(terminal);
    else if(!onReply&&!['held','delivered'].includes(status))done.resolve({status,receipt:value});
  }
  function consume(event){
    if(event.kind==='sent'){
      if(!pending||event.id!==pending.id)throw failure('invalid_outgoing','Unexpected dispatch result');
      const {sent}=event;
      if(!sent?.success||!sent.msg_id){pending.reject(failure(sent?.success===false||sent?.error?'send_failed':'outcome_unknown',sent?.error||sent?.message||'Missing native send result'));return}
      ids.set(sent.msg_id,event.id);pending.resolve();
      for(const r of early.get(sent.msg_id)||[])receipt(r);early.clear();return;
    }
    const text=event.text;
    if(event.kind==='peer'){
      const match=/^<cross-session-message from="([^"]+)"[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/.exec(text);
      if(!match||match[1]!==target||!match[2].trim())return;
      validate();
      const reply={status:'received',from:target,text:match[2],messageId:null,receivedAt:new Date().toISOString()};
      const terminal=onReply?onReply(reply):reply;if(terminal)done.resolve(terminal);
    }else if(event.kind==='unclassified'&&text.startsWith('[Cross-session delivery notice]')){
      const match=/^\[Cross-session delivery notice\] [^(]*?\b(held|refused|denied|expired|dropped|delivered)\b[^(]*\(recipient: ([^;]+); msg_id: ([0-9a-f-]{36})\)/.exec(text);
      if(match&&match[2]===target){validate();receipt({status:match[1],native:match[3],reason:text})}
    }
  }
  function read(){
    try{
      for(let file;existsSync(file=join(cwd,`${seq}.event`));seq++){
        const event=JSON.parse(readFileSync(file,'utf8'));unlinkSync(file);consume(event);
      }
    }catch(e){if(e.code==='target_changed')done.resolve({status:'target_changed'});stop(e)}
  }
  async function close(){
    stopping=true;watcher?.close();clearTimeout(timer);child.stdin.end();
    const kill=setTimeout(()=>child.kill(),3000);
    try{await exit.promise}finally{clearTimeout(kill);rmSync(cwd,{recursive:true,force:true})}
  }
  try{
    watcher=watch(cwd,read);watcher.on('error',stop);
    createInterface({input:child.stdout}).on('line',line=>{
      try{
        const msg=JSON.parse(line);
        if(msg.type==='control_response'&&msg.response?.subtype==='success'&&readFileSync(join(cwd,'initialized'),'utf8')===id)ready.resolve();
        if(msg.type==='assistant')stop(failure('peer_unavailable','Claude Code did not load the transport mod'));
      }catch(e){stop(e)}
    });
    child.stdin.write(JSON.stringify({type:'control_request',request_id:randomUUID(),request:{subtype:'initialize'}})+'\n');
    timer=setTimeout(()=>stop(failure('peer_unavailable','Claude Code messaging peer did not initialize')),8000);
    await ready.promise;clearTimeout(timer);
    const registry=join(root,'sessions',`${child.pid}.json`),peer=windows?windows.readRegistration(registry,child.pid):JSON.parse(readFileSync(registry,'utf8'));
    if(peer.sessionId!==id||peer.pid!==child.pid||!peer.messagingSocketPath)throw failure('peer_unavailable','Missing native peer registration');
    return {address:'uds:'+peer.messagingSocketPath,peer:{id,pid:child.pid,procStart:peer.procStart},close,
      cancel:()=>done.resolve({status:'cancelled'}),wait:seconds=>{timer=setTimeout(()=>done.resolve({status:'timeout'}),seconds*1000);return done.promise},
      async send(payload){
        if(stopping)throw failure('channel_unavailable','Messaging peer exited');
        const {msg_id,message}=JSON.parse(payload);
        if(windows)windows.writePipe(row,undefined,validate);else validate();
        pending={...Promise.withResolvers(),id:msg_id};
        const timeout=setTimeout(()=>stop(failure('outcome_unknown','Peer did not confirm submission')),8000);
        try{
          child.stdin.write(JSON.stringify({type:'user',session_id:id,parent_tool_use_id:null,message:{role:'user',content:JSON.stringify({id:msg_id,text:message.content})}})+'\n');
          await pending.promise;
        }finally{clearTimeout(timeout);pending=undefined}
      }
    };
  }catch(e){await close();throw e}
}
