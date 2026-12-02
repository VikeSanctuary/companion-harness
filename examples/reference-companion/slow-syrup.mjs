// Experimental opt-in Slow Syrup backend for the reference companion.
import {readFile,mkdir} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import * as local from './core.mjs';
const prefix='hearthstone_pilot_v1',memTag='hearthstone_memory_v1',sessionTag='hearthstone_session_v1',reflectionTag='hearthstone_reflection_v1';
const secret=s=>/slow_[a-f0-9]{64}|api[ _-]?key|secret[ _-]?key|password|service_role|bearer\s+|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{15,}/i.test(String(s));
const safe=(s,n)=>secret(s)?'[redacted sensitive content]':String(s??'').slice(0,n);
const unpack=r=>{try{const v=JSON.parse(r.content);return v.protocol===prefix?{...v,id:r.id,at:r.created_at}:null;}catch{return null;}};
export async function createSlowSyrupBackend({url,tokenFile,fetchImpl=fetch}) {
 const endpoint=new URL(url);
 if(endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash)throw Error('Room endpoint must be HTTPS without embedded credentials');
 const token=(await readFile(tokenFile,'utf8')).trim();
 if(!/^slow_[a-f0-9]{64}$/.test(token))throw Error('Invalid room credential file');
 let ownerId=null,state=null;const opened=new Set();
 async function call(verb,payload={}){
  const request_id=randomUUID();
  const res=await fetchImpl(endpoint,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({verb,request_id,payload}),signal:AbortSignal.timeout(30000)});
  if(!res.ok)throw Error('Slow Syrup '+verb+' HTTP '+res.status);
  const r=await res.json();
  if(!r.receipt_id||r.request_id!==request_id||r.verb!==verb||!r.companion_id||(ownerId&&r.companion_id!==ownerId))throw Error('Unverified room response');
  ownerId=r.companion_id;return r;
 }
 async function search(query){const r=await call('search_memory',{query});if(!Array.isArray(r.data))throw Error('Invalid search response');return r.data;}
 async function write(verb,entry,evidence_class,extra={}){
  const event_id=randomUUID(),body={...entry,protocol:prefix,event_id};
  const content=JSON.stringify(body);
  const r=await call(verb,{content,evidence_class,source_ref:'reference-companion:'+event_id,...extra});
  const check=(await search(event_id)).find(x=>x.id===r.data?.id&&x.content===content);
  if(!check)throw Error('Room write readback not verified');
  return {record:unpack(check),receipt:r};
 }
 async function wake(home,activeSessionId=null,question=''){
  const w=await call('wake'),identity=w.data?.identity;
  if(!identity||identity.companion_id!==ownerId||!identity.name||!identity.human)throw Error('Room identity not verified');
  const general=await search(memTag),relevant=[];
  const keys=[...new Set(String(question).toLowerCase().match(/[a-z0-9]{4,}/g)||[])].filter(x=>!['what','have','that','this','with','about','your','from','were','they','when','please'].includes(x)).slice(0,3);
  for(const k of keys)relevant.push(...await search(k));
  const rows=[...new Map([...(w.data.recent_records||[]),...general,...relevant].map(r=>[r.id,r])).values()];
  const memories=rows.flatMap(r=>{const v=unpack(r);if(v?.tag===memTag)return[v];if(!v&&['memory','scroll','correction'].includes(r.kind))return[{id:r.id,summary:r.content,source:r.kind==='correction'?'owner_correction':r.evidence_class,weight:7,memory_type:'significant',mentions:1,at:r.created_at}];return[];});
  const markers=(await search(sessionTag)).map(unpack).filter(x=>x?.tag===sessionTag),latest=markers[0];
  const degraded=latest?.kind==='start'&&latest.session_id!==activeSessionId;
  const reflections=(await search(reflectionTag)).map(unpack).filter(x=>x?.tag===reflectionTag).slice(0,3);
  state={identity:{id:ownerId,name:identity.name,owner:identity.human},memories,handoff:markers.find(x=>x.kind==='handoff')||null,reflections,status:degraded?'DEGRADED':(latest||memories.length?'COMPLETE':'FIRST_WAKE'),reason:degraded?'Prior room session lacks a verified handoff':undefined};
  return state;
 }
 async function recordTurn(home,sessionId,user,assistant){
  if(!opened.has(sessionId)){await write('seal',{tag:sessionTag,kind:'start',session_id:sessionId},'observation');opened.add(sessionId);}
  await mkdir(home,{recursive:true,mode:0o700});
  await local.recordTurn(home,sessionId,safe(user,8000),safe(assistant,12000));
 }
 async function saveCandidate(home,candidate,sourceMessage,sessionId){
  if(secret(sourceMessage)||secret(candidate?.summary))return{saved:false,outcome:'blocked',reason:'Credential-like content'};
  const v=local.validateCandidate(candidate,sourceMessage);
  if(!v.ok)return{saved:false,outcome:candidate?.save===true?'rejected':'declined',reason:v.reason};
  if(v.memory_type==='little_thing'&&!(await local.littleThingsEnabled(home)))return{saved:false,outcome:'blocked',reason:'Everyday capture disabled'};
  const s=await wake(home,sessionId,sourceMessage);
  if(s.status==='DEGRADED')throw Error('Continuity degraded');
  const old=s.memories.find(m=>v.memory_type==='little_thing'&&m.memory_type==='little_thing'&&m.key===v.key);
  if(old){
   if((old.sessions_seen||[]).includes(sessionId))return{saved:false,outcome:'duplicate',reason:'Already seen in this session'};
   const {id,at,event_id,...prior}=old;
   const r=await write('correct',{...prior,tag:memTag,mentions:(old.mentions||1)+1,sessions_seen:[...(old.sessions_seen||[]),sessionId],reinforcement_excerpt:v.evidence},'user_statement',{corrects_id:id,reason:'Repeated owner-offered everyday detail'});
   return{saved:false,reinforced:true,outcome:'reinforced',memory:r.record,receipt:r.receipt};
  }
  if(s.memories.some(m=>String(m.summary).toLowerCase().replace(/[^a-z0-9]/g,'')===v.summary.toLowerCase().replace(/[^a-z0-9]/g,'')))return{saved:false,outcome:'duplicate',reason:'Duplicate memory'};
  if(s.memories.filter(m=>m.source==='companion_selected_from_user_turn'&&m.at?.startsWith(new Date().toISOString().slice(0,10))).length>=10)return{saved:false,outcome:'blocked',reason:'Daily capture limit reached'};
  const r=await write('remember',{tag:memTag,summary:v.summary,weight:v.weight,why:v.reason,memory_type:v.memory_type,category:v.category||null,key:v.key||null,source:'companion_selected_from_user_turn',source_excerpt:v.evidence,mentions:1,sessions_seen:[sessionId]},'user_statement');
  return{saved:true,outcome:'saved',memory:r.record,receipt:r.receipt};
 }
 async function correctMemory(home,id,replacement){
  const current=(await search(memTag)).map(unpack).find(m=>m?.id===id)||state?.memories.find(m=>m.id===id);
  if(!current)throw Error('No active retrieved memory with that ID');
  const summary=String(replacement).trim();
  if(summary.length<8||summary.length>260||secret(summary))throw Error('Invalid correction text');
  const {id:old,at,event_id,...prior}=current;
  const r=await write('correct',{...prior,tag:memTag,summary,source:'owner_correction',correction_id:id},'user_statement',{corrects_id:id,reason:'Explicit owner correction'});return r.record;
 }
 async function endSession(home,sessionId,turns){
  if(!turns.length)return null;
  const excerpts=turns.slice(-4).map(t=>({user:safe(t.user,700),companion:safe(t.assistant,700)}));
  return(await write('seal',{tag:sessionTag,kind:'handoff',session_id:sessionId,excerpts},'observation')).record;
 }
 async function recordReflection(home,p){
  const ids=[...new Set(Array.isArray(p?.evidence_ids)?p.evidence_ids:[])],insight=String(p?.insight||'').trim(),confidence=Number(p?.confidence);
  if(!['pattern','none'].includes(p?.mode)||insight.length<15||insight.length>500||secret(insight)||!Number.isFinite(confidence)||confidence<0||confidence>1)throw Error('Invalid reflection');
  if(p.mode==='pattern'&&(ids.length<2||ids.length>6||!ids.every(id=>state?.memories.some(m=>m.id===id))))throw Error('Reflection requires real retrieved memory IDs');
  return(await write('seal',{tag:reflectionTag,mode:p.mode,insight,confidence,evidence_ids:p.mode==='pattern'?ids:[],status:'provisional_not_factual_memory'},'inference')).record;
 }
 return{...local,wake,recordTurn,saveCandidate,correctMemory,endSession,recordReflection};
}
