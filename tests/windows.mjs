// Run with the native Claude Code CLI on PATH. Two real endpoints, no model or account.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { createSessions } from '../skills/talking-with-claude-code/scripts/sessions.mjs';

const cli=join(import.meta.dir,'../skills/talking-with-claude-code/scripts/sessions.mjs');
const exe=Bun.which('claude.exe');assert.ok(exe,'Put the native Claude Code CLI on PATH');
const root=mkdtempSync(join(tmpdir(),'ccs native ')),plugin=join(root,'echo'),configDir=join(root,'config');
const api=createSessions({configDir});
const env={...process.env,CLAUDE_CONFIG_DIR:configDir,ANTHROPIC_API_KEY:'offline',ANTHROPIC_BASE_URL:'http://127.0.0.1:0',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
const run=async (args,code=0)=>{
  const child=Bun.spawn([process.execPath,cli,'--config-dir',configDir,...args],{env,stdout:'pipe',stderr:'pipe'});
  const [exit,out,err]=await Promise.all([child.exited,child.stdout.text(),child.stderr.text()]);
  assert.equal(exit,code,err||out);return JSON.parse(out||err);
};
const register=`export const register=on=>{
  on('prompt.submit',async ($,e)=>{
    if(e.origin?.kind==='peer'){
      const tag=e.text.match(/^<cross-session-message from="([^"]+)"[^>]*>\\n([\\s\\S]*)\\n<\\/cross-session-message>$/);
      if(tag){
        const [,to,body]=tag;
        if(body.startsWith('Exact ')){await $.fs.write('exact.tmp',body);await $.fs.rename('exact.tmp','exact')}
        else if(body.includes('Reply using SendMessage only to the exact from address above.')){
          await $.session.send({to,text:'answer '+body.split('\\n')[0]});
          if(body.startsWith('first'))await $.session.send({to,text:'second update'});
        }
      }
    }
    return {drop:'Fixture only'};
  });
}`;
async function check(policy){
  const id=randomUUID(),child=Bun.spawn([exe,'-p','--session-id',id,'--input-format','stream-json','--output-format','stream-json','--verbose','--tools','SendMessage','--strict-mcp-config','--settings',JSON.stringify({crossSessionInbound:policy}),'--plugin-dir',plugin],{cwd:root,env,stdin:'pipe',stdout:'pipe',stderr:'inherit'});
  const pid=child.pid,timeout=setTimeout(()=>child.kill(),45000);
  try{
    child.stdin.write(JSON.stringify({type:'control_request',request_id:randomUUID(),request:{subtype:'initialize'}})+'\n');await child.stdin.flush();
    const lines=createInterface({input:Readable.fromWeb(child.stdout)});
    await new Promise((resolve,reject)=>{lines.on('line',s=>{if(JSON.parse(s).type==='control_response')resolve()});lines.once('close',()=>reject(Error('Target exited before init')))});
    const listed=await api.list({noPreview:true});assert.equal(listed.sessions.find(s=>s.id===id&&s.pid===pid)?.processIdentity,'verified');
    assert.equal(listed.counts.verified,1);
    assert.equal((await run(['list','--no-preview'])).counts.verified,1);
    const opened=await run(['open','--id',id,'--pid',String(pid),'--name','Test · 双工','--sender-mode','prompting','--ttl','40']);
    const channel=api.resumeChannel({handle:opened.channel,cursor:opened.cursor});
    const handle=channel.handle,ready=JSON.parse(readFileSync(join(dirname(handle),'ready.json')));
    try{
      console.log(policy,'verify reply routing');
      assert.equal((await run(['channels'])).channels.find(c=>c.channel===handle)?.status,'open');
      const messageId=randomUUID(),args=['send','--channel',handle,'--message-id',messageId,'--text','first 🌱'];
      assert.equal((await run(args)).status,'submitted');assert.equal((await run(args)).reused,true);
      assert.equal((await run([...args.slice(0,-1),'different'],1)).error,'idempotency_conflict');
      assert.equal((await run(['wait','--channel',handle,'--after',randomUUID()+':1','--timeout','1'],1)).error,'cursor_mismatch');
      assert.equal((await channel.status({messageId})).status,'submitted');
      const first=await channel.wait({timeout:policy==='hold'?2:6,until:'reply'});
      if(policy==='accept'){
        assert.equal(first.reply.text,'answer first 🌱');
        const saved=api.resumeChannel(JSON.parse(JSON.stringify(channel)));
        assert.equal((await saved.wait({until:'reply',timeout:5})).reply.text,'second update');
        assert.equal((await saved.wait({timeout:1})).reply.status,'timeout');
        console.log('verify follow and replay');
        const follow=Bun.spawn([process.execPath,cli,'follow','--channel',handle,'--after',saved.cursor],{env,stdout:'pipe',stderr:'inherit'});
        const stop=setTimeout(()=>follow.kill(),8000);
        try{
          await saved.send({text:'follow-up'});
          const lines=createInterface({input:Readable.fromWeb(follow.stdout)});
          const line=await lines[Symbol.asyncIterator]().next();assert.ok(!line.done);
          assert.equal(JSON.parse(line.value).reply.text,'answer follow-up');
        }finally{clearTimeout(stop);if(follow.exitCode===null)follow.kill();await follow.exited}
        assert.equal((await saved.wait({until:'reply',timeout:5})).reply.text,'answer follow-up');
        assert.equal((await run(['wait','--channel',handle,'--after','0','--until','reply','--timeout','2'])).reply.text,first.reply.text);
      }else{
        assert.equal(first.receipts[0].receipt.messageId,messageId);assert.equal(first.receipts[0].receipt.correlated,true);
        assert.equal(first.receipts[0].receipt.status,policy==='hold'?'held':'refused');assert.equal(first.reply.status,policy==='hold'?'timeout':'receipt');
      }
    }catch(e){console.error('Channel assertion failed',e);throw e}finally{await channel.close()}
    console.log(policy,'verify one-shot request');
    assert.ok(!existsSync(handle));assert.ok(!(await api.list({noPreview:true})).sessions.some(s=>s.pid===ready.peer.pid));
    const {request}=await api.send({id,pid,text:'single',wait:0,replyTtl:20});
    try{
      const {reply}=await api.wait({request,timeout:policy==='hold'?2:5});
      assert.equal(reply.status,policy==='hold'?'timeout':policy==='refuse'?'refused':'received');
      if(policy==='accept')assert.equal(reply.text,'answer single');
      if(policy!=='hold')assert.deepEqual((await api.wait({request,timeout:2})).reply,reply);
    }finally{await api.close({request})}
    if(policy==='accept'){
      const text='Exact 文本\nsecond line',exact=join(root,'exact'),changes=watch(root),signal=AbortSignal.timeout(10000);
      try{
        await api.send({id,pid,text});
        while(!existsSync(exact))await once(changes,'change',{signal});
        assert.equal(readFileSync(exact,'utf8'),text);
      }finally{changes.close()}
    }
    console.log('PASS native Windows',policy);
  }finally{child.stdin.end();await child.exited;clearTimeout(timeout)}
}
try{
  mkdirSync(configDir);mkdirSync(join(plugin,'.claude-plugin'),{recursive:true});mkdirSync(join(plugin,'hooks'));
  writeFileSync(join(plugin,'.claude-plugin','plugin.json'),JSON.stringify({name:'echo-test',version:'0.1.0'}));
  writeFileSync(join(plugin,'hooks','hooks.json'),JSON.stringify({modules:['./register.ts']}));writeFileSync(join(plugin,'hooks','register.ts'),register);
  for(const policy of ['accept','hold','refuse'])await check(policy);
}finally{rmSync(root,{recursive:true,force:true})}
