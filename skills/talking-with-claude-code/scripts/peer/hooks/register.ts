import type { EngineInterface, Register } from 'claude-code';

function publish($:EngineInterface,queue:{seq:number;tail:Promise<void>},event:object){
  // 读取端按连续编号取件。并发回调串行发布，失败只通知当前调用方，不占用编号。
  const result=queue.tail.then(async()=>{
    const file=`${queue.seq+1}.event`;
    await $.fs.write(file+'.tmp',JSON.stringify(event));await $.fs.rename(file+'.tmp',file);
    queue.seq++;
  });
  queue.tail=result.catch(()=>{});
  return result;
}

export const register: Register = on => {
  const queue={seq:0,tail:Promise.resolve()};
  let target='';
  on('session.start',async ($,e,next)=>{
    const result=await next(e);
    if(e.isInteractive)return result;
    const job=JSON.parse(await $.fs.read('peer.json'));
    if(job.id!==await $.session.id())return result;
    target=job.target;
    await $.fs.write('initialized',job.id);
    return result;
  });
  // prompt.submit 可能把多条回信合并。按单条投递收取，并等原生入站策略放行后再转交给 Bun。
  on('session.receive',async ($,e,next)=>{
    const result=await next(e);
    if(target&&e.origin.kind==='peer'&&result.text)await publish($,queue,{kind:'peer',text:result.text});
    return result;
  });
  on('prompt.submit',async ($,e,next)=>{
    if(!target)return next(e);
    if(e.origin?.kind==='sdk'){
      const {id,text}=JSON.parse(e.text);
      const sent=await $.tool.call({tool:'SendMessage',to:target,message:text}).catch(()=>null);
      await publish($,queue,{kind:'sent',id,sent:sent&&('deny' in sent?{error:sent.deny}:sent.result)});
    }else if(e.origin?.kind==='unclassified')await publish($,queue,{kind:e.origin.kind,text:e.text});
    return {drop:'Transport only'};
  });
};
