import { CString, dlopen, ptr, toArrayBuffer } from 'bun:ffi';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';

const kernel=dlopen('kernel32.dll',{
  CreateDirectoryW:{args:['ptr','ptr'],returns:'i32'},
  OpenProcess:{args:['u32','i32','u32'],returns:'ptr'},
  GetProcessTimes:{args:['ptr','ptr','ptr','ptr','ptr'],returns:'i32'},
  CloseHandle:{args:['ptr'],returns:'i32'},
  LocalFree:{args:['ptr'],returns:'ptr'},
  CreateFileW:{args:['ptr','u32','u32','ptr','u32','u32','ptr'],returns:'i64'},
  GetNamedPipeServerProcessId:{args:['ptr','ptr'],returns:'i32'},
  WriteFile:{args:['ptr','ptr','u32','ptr','ptr'],returns:'i32'},
  GetOverlappedResultEx:{args:['ptr','ptr','ptr','u32','i32'],returns:'i32'},
  CancelIoEx:{args:['ptr','ptr'],returns:'i32'},
  GetOverlappedResult:{args:['ptr','ptr','ptr','i32'],returns:'i32'},
  GetLastError:{args:[],returns:'u32'}
}).symbols;
const security=dlopen('advapi32.dll',{
  GetNamedSecurityInfoW:{args:['ptr','u32','u32','ptr','ptr','ptr','ptr','ptr'],returns:'u32'},
  OpenProcessToken:{args:['ptr','u32','ptr'],returns:'i32'},
  GetTokenInformation:{args:['i64','u32','ptr','u32','ptr'],returns:'i32'},
  ConvertSidToStringSidA:{args:['ptr','ptr'],returns:'i32'},
  ConvertStringSecurityDescriptorToSecurityDescriptorW:{args:['ptr','u32','ptr','ptr'],returns:'i32'},
  GetAce:{args:['ptr','u32','ptr'],returns:'i32'},
  IsWellKnownSid:{args:['ptr','u32'],returns:'i32'},
  EqualSid:{args:['ptr','ptr'],returns:'i32'}
}).symbols;

// chmod(0600) does not make Windows files private. Protect the directory before publishing any contents.
export function privateDirectory(){
  const directory=join(tmpdir(),'ccs-request-'+randomUUID()),path=Buffer.from(directory+'\0','utf16le');
  const user=new BigUint64Array(16),length=new Uint32Array(1),sid=new BigUint64Array(1),descriptor=new BigUint64Array(1);
  try{
    if(!security.GetTokenInformation(-4n,1,ptr(user),user.byteLength,ptr(length))||!security.ConvertSidToStringSidA(Number(user[0]),ptr(sid)))fail('unsafe_request','Cannot verify Windows user');
    const owner=new CString(Number(sid[0])).toString(),sddl=Buffer.from(`O:${owner}D:P(A;OICI;FA;;;${owner})\0`,'utf16le');
    if(!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl),1,ptr(descriptor),null))fail('unsafe_request','Cannot create private ACL');
    const attributes=new BigUint64Array([24n,descriptor[0],0n]);
    if(!kernel.CreateDirectoryW(ptr(path),ptr(attributes)))fail('unsafe_request',`Cannot create private directory (Win32 ${kernel.GetLastError()})`);
    return realpathSync(directory);
  }finally{if(sid[0])kernel.LocalFree(Number(sid[0]));if(descriptor[0])kernel.LocalFree(Number(descriptor[0]))}
}
export const privateState=file=>trustedFile(file,process.pid,true);
export function readRegistration(file,pid){
  const directory=dirname(file),parent=lstatSync(directory);
  if(!parent.isDirectory()||parent.isSymbolicLink()||!trustedFile(directory,pid,false))fail('unsafe_registry','Untrusted session registry directory');
  const stat=lstatSync(file,{bigint:true});
  if(!stat.isFile()||stat.isSymbolicLink()||!trustedFile(file,pid,false))fail('unsafe_registry','Untrusted session registration');
  // 注册信息可能被原子替换。只从与已检查文件身份一致的打开句柄读取。
  const fd=openSync(file,'r');
  try{
    const opened=fstatSync(fd,{bigint:true});
    if(!stat.ino||opened.ino!==stat.ino||opened.dev!==stat.dev)fail('target_changed','Registration changed while opening');
    return JSON.parse(readFileSync(fd,'utf8'));
  }finally{closeSync(fd)}
}
export function checkPeer(directory,ready){
  const peer=ready.peer,file=join(directory,'sessions',peer.pid+'.json');
  if(processStart(peer.pid)!==peer.procStart)throw Error('Peer unavailable');
  const row=readRegistration(file,peer.pid);
  if(row.pid!==peer.pid||row.sessionId!==peer.id||row.procStart!==peer.procStart||'uds:'+row.messagingSocketPath!==ready.address)throw Error('Peer identity changed');
}

function trustedFile(file,pid,privateOnly){
  const path=Buffer.from(file+'\0','utf16le'),owner=new BigUint64Array(1),acl=new BigUint64Array(1),ace=new BigUint64Array(1),descriptor=new BigUint64Array(1);
  if(security.GetNamedSecurityInfoW(ptr(path),1,5,ptr(owner),null,ptr(acl),null,ptr(descriptor))!==0)return false;
  const user=new BigUint64Array(16),info=new BigUint64Array(16),length=new Uint32Array(1),token=new BigUint64Array(1);
  let processHandle;
  try{
    if(!owner[0]||!acl[0]||!security.GetTokenInformation(-4n,1,ptr(user),user.byteLength,ptr(length)))return false;
    const me=Number(user[0]),count=new DataView(toArrayBuffer(Number(acl[0]),0,8)).getUint16(4,true);
    if(privateOnly&&count!==1)return false;
    for(let i=0;i<count;i++){
      if(!security.GetAce(Number(acl[0]),i,ptr(ace)))return false;
      const header=new DataView(toArrayBuffer(Number(ace[0]),0,8)),type=header.getUint8(0),sid=Number(ace[0])+8;
      if(!privateOnly&&(type===1||header.getUint8(1)&8))continue; // DENY 或仅继承
      if(type!==0)return false;
      if(security.EqualSid(me,sid))continue;
      // 私有状态只允许自己。注册文件可继承 SYSTEM、Administrators 的写权限，其他账户最多只读。
      const writes=header.getUint32(4,true)&0x500d0156; // GENERIC_WRITE/ALL、删除（含 FILE_DELETE_CHILD）、改 ACL/所有者、写数据和属性
      if(privateOnly||(writes&&!security.IsWellKnownSid(sid,22)&&!security.IsWellKnownSid(sid,26)))return false;
    }
    const owned=security.EqualSid(me,Number(owner[0]));
    if(pid===process.pid&&owned)return true;
    // 注册文件所有者不能证明目标进程身份。提升权限的 CC 还可能以 Administrators 为默认所有者。
    processHandle=kernel.OpenProcess(0x1000,0,pid);
    if(!processHandle&&kernel.GetLastError()===87)fail('ESRCH','Registered process exited');
    if(!processHandle||!security.OpenProcessToken(processHandle,8,ptr(token)))return false;
    if(!security.GetTokenInformation(token[0],1,ptr(info),info.byteLength,ptr(length))||!security.EqualSid(me,Number(info[0])))return false;
    return !!owned||!!(security.GetTokenInformation(token[0],4,ptr(info),info.byteLength,ptr(length))&&security.EqualSid(Number(owner[0]),Number(info[0])));
  }finally{
    if(token[0])kernel.CloseHandle(Number(token[0]));
    if(processHandle)kernel.CloseHandle(processHandle);
    kernel.LocalFree(Number(descriptor[0]));
  }
}

export function processStart(pid){
  const handle=kernel.OpenProcess(0x1000,0,pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if(!handle)return null;
  try{
    // Claude stores the decimal FILETIME, not Unix milliseconds. Never round it through a JS number.
    const times=new BigUint64Array(4);
    return kernel.GetProcessTimes(handle,ptr(times),ptr(times,8),ptr(times,16),ptr(times,24))?String(times[0]):null;
  }finally{kernel.CloseHandle(handle)}
}

const fail=(code,message)=>{throw Object.assign(new Error(message),{code})};
export function inbox(row){
  const path=row.messagingSocketPath;
  if(typeof path!=='string'||!/^\\\\\.\\pipe\\(?:LOCAL\\)?[\w.-]+$/i.test(path))fail('socket_unavailable','Session has no local named pipe');
  return {path,pid:row.pid};
}

export function ownHook(row){
  return row.sessionId===process.env.CLAUDE_CODE_SESSION_ID&&row.messagingSocketPath===process.env.CLAUDE_CODE_MESSAGING_SOCKET&&!!process.env.CLAUDE_CODE_MESSAGING_TOKEN;
}

export function writePipe(row,payload,validate){
  const socket=inbox(row),path=Buffer.from(socket.path+'\0','utf16le');
  // OPEN_EXISTING, overlapped I/O, identification only. Verify the server on the connected handle before authenticating.
  const handle=Number(kernel.CreateFileW(ptr(path),0x40000000,0,null,3,0x40110000,null));
  if(handle===-1)fail('socket_unavailable',`Cannot open the session pipe (Win32 ${kernel.GetLastError()})`);
  try{
    const pid=new Uint32Array(1);
    if(!kernel.GetNamedPipeServerProcessId(handle,ptr(pid))||pid[0]!==socket.pid)fail('target_changed','Named pipe server does not match the registered PID');
    validate();
    if(payload===undefined)return;
    if(!ownHook(row))fail('authentication_required','Only a hook of this target may post directly to its inbox');
    const auth=JSON.stringify({type:'auth',token:process.env.CLAUDE_CODE_MESSAGING_TOKEN});
    const bytes=Buffer.from(auth+'\n'+payload),written=new Uint32Array(1),io=new BigUint64Array(4);
    if(!kernel.WriteFile(handle,ptr(bytes),bytes.length,ptr(written),ptr(io))&&!kernel.GetOverlappedResultEx(handle,ptr(io),ptr(written),5000,0)){
      // Windows may still reference both buffers until cancellation completes.
      kernel.CancelIoEx(handle,ptr(io));kernel.GetOverlappedResult(handle,ptr(io),ptr(written),1);
      fail('outcome_unknown','Pipe write interrupted; inspect the recipient before retrying');
    }
    if(written[0]!==bytes.length)fail('outcome_unknown','Incomplete pipe write; inspect the recipient before retrying');
  }finally{kernel.CloseHandle(handle)}
}
