import type { Register } from 'claude-code';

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
  on('prompt.submit',async ($,e,next)=>{
    if(!target)return next(e);
    const file=`${++seq}.event`;
    let event:object={kind:'ignored'};
    if(e.origin?.kind==='sdk'){
      const {id,text}=JSON.parse(e.text);
      const sent=await $.tool.call({tool:'SendMessage',to:target,message:text}).catch(()=>null);
      event={kind:'sent',id,sent:sent&&('deny' in sent?{error:sent.deny}:sent.result)};
    }else if(e.origin?.kind==='peer'||e.origin?.kind==='unclassified')event={kind:e.origin.kind,text:e.text};
    await $.fs.write(file+'.tmp',JSON.stringify(event));await $.fs.rename(file+'.tmp',file);
    return {drop:'Transport only'};
  });
};
