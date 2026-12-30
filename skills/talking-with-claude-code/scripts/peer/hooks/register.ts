import type { EngineInterface, Register } from 'claude-code';

async function publish($:EngineInterface,seq:number,event:object){
  const file=`${seq}.event`;
  await $.fs.write(file+'.tmp',JSON.stringify(event));await $.fs.rename(file+'.tmp',file);
}

export const register: Register = on => {
  let target='',seq=0;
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
    if(target&&e.origin.kind==='peer'&&result.text)await publish($,++seq,{kind:'peer',text:result.text});
    return result;
  });
  on('prompt.submit',async ($,e,next)=>{
    if(!target)return next(e);
    if(e.origin?.kind==='sdk'){
      const {id,text}=JSON.parse(e.text);
      const sent=await $.tool.call({tool:'SendMessage',to:target,message:text}).catch(()=>null);
      await publish($,++seq,{kind:'sent',id,sent:sent&&('deny' in sent?{error:sent.deny}:sent.result)});
    }else if(e.origin?.kind==='unclassified')await publish($,++seq,{kind:e.origin.kind,text:e.text});
    return {drop:'Transport only'};
  });
};
