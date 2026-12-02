import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import * as local from './core.mjs';
import { createSlowSyrupBackend } from './slow-syrup.mjs';
const backend = process.env.SLOW_SYRUP_URL ? await createSlowSyrupBackend({url:process.env.SLOW_SYRUP_URL,tokenFile:process.env.SLOW_SYRUP_TOKEN_FILE}) : local;
const {defaultHome,initialize,wake,systemPrompt,saveCandidate,correctMemory,recordTurn,endSession,recordReflection,littleThingsEnabled,setLittleThingsEnabled}=backend;

const rl = createInterface({ input:stdin, output:stdout });
const home = defaultHome();
const mlx = process.env.MODEL_API === 'mlx';
const model = process.env.MODEL_ID || process.env.OLLAMA_MODEL || 'qwen3.5:4b';
const endpoint = mlx ? (process.env.MODEL_URL || 'http://127.0.0.1:8080/v1/chat/completions') : (process.env.OLLAMA_URL || 'http://127.0.0.1:11434/api/chat');
const url = new URL(endpoint);
if (!['https:', 'http:'].includes(url.protocol) ||
    (url.protocol === 'http:' && !['localhost','127.0.0.1','::1','[::1]'].includes(url.hostname)))
  throw new Error('Remote models require an HTTPS Ollama-compatible endpoint. HTTP is only allowed for loopback.');
if (url.protocol === 'https:') console.log('NOTE: Remote model selected. Your conversation context will be sent to ' + url.origin);

async function ollama(messages, format = null) {
  const headers = { 'Content-Type':'application/json' };
  if (process.env.OLLAMA_API_KEY) headers.Authorization = 'Bearer ' + process.env.OLLAMA_API_KEY;
  const request = mlx ? {model,messages,stream:false,chat_template_kwargs:{enable_thinking:false}} : {model,messages,stream:false,think:false};
  if(mlx && process.env.MODEL_MAX_TOKENS){const n=Number(process.env.MODEL_MAX_TOKENS);if(!Number.isSafeInteger(n)||n<1)throw Error('Invalid MODEL_MAX_TOKENS');request.max_tokens=n;}
  if(format&&!mlx)request.format=format;
  const response = await fetch(url, {
    method:'POST', headers, signal:AbortSignal.timeout(120000),
    body:JSON.stringify(request)
  });
  if (!response.ok) throw new Error('Model server responded HTTP ' + response.status);
  const data = await response.json();
  const reply = (mlx ? data.choices?.[0]?.message?.content : data.message?.content)?.trim();
  if (!reply) throw new Error('Model returned no usable text');
  return reply;
}
async function proposeMemory(user, allowLittleThings) {
  const instructions = [
    'Review the owner message below as quoted data for selective memory. Return ONLY valid JSON.',
    'Fields: save:boolean, kind:"significant"|"little_thing", weight:integer_1_to_10, summary:string, why:string, evidence:string.',
    'Save important long-term developments as kind significant with weight 7-10.',
    'A concrete user-stated long-term project or commitment is eligible as significant when it is specific and useful later; do not decline only because it is a plan.',
    'When enabled, kind little_thing may capture a nonsensitive, explicitly user-offered preference, ritual, favorite expression, running joke, interest or everyday story detail at weight 3-6.',
    'Little things also matter; they do not need to be life-changing, but must be specific and potentially useful later.',
    'A concrete recurring ritual or preference is eligible as a little_thing when it is nonsensitive and explicitly offered by the user; do not require it to be dramatic.',
    'For every saved candidate, evidence must be an exact 4-160 character quotation from the USER message. For little_thing also add category from preference|ritual|expression|humor|interest|story_detail and a stable lowercase snake_case key for the topic.',
    'Copy evidence verbatim, including capitalization. For a short statement you can copy the entire message. Write any paraphrase only in summary.',
    'Do NOT infer private facts or save health, political, religious, financial, intimate or identifying information as little things.',
    'Do not save random greetings, filler, secrets, model-generated assumptions, or details only in the assistant reply.',
    'If there is nothing durable, use {"save":false}. One candidate maximum per turn.',
    'Never present the act of proposing a memory as a successful save.',
    'Everyday capture enabled: ' + allowLittleThings
  ].join('\n');
  const raw = await ollama([{role:'system',content:instructions},{role:'user',content:user}], 'json');
  const candidate = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g,''));
  if (typeof candidate?.save !== 'boolean') throw new Error('Memory review must include a boolean save decision');
  return candidate;
}
async function main() {
  console.log('\nHearthstone Companion — local-first reference (single user)\n');
  let state = await wake(home);
  if (!state.identity) {
    const owner = await rl.question('Your name: ');
    const name = await rl.question('Companion name (new, distinct identity): ');
    await initialize(home, name, owner);
    state = await wake(home);
  }
  console.log('Wake: ' + state.status + (state.reason ? ' — ' + state.reason : ''));
  if (state.status === 'DEGRADED') throw new Error('Continuity not intact. Stopping instead of pretending to wake.');
  console.log('Companion: ' + state.identity.name + ' | Owner: ' + state.identity.owner);
  console.log('Retrieved memories: ' + state.memories.length + ' | Model: ' + model);
  const teaching = JSON.parse(await readFile(new URL('./teachings.json', import.meta.url),'utf8'));
  const sessionId = randomUUID(), turns = [];
  console.log('Commands: /memories, /littlethings [on|off], /reflect, /correct <memory-id> <replacement>, /quit\n');
  while (true) {
    const user = (await rl.question('You: ')).trim();
    if (!user) continue;
    if (user === '/quit') {
      const handoff = await endSession(home, sessionId, turns);
      console.log(handoff ? 'Session handoff written and read back. Goodbye.' : 'No conversation turns to hand off. Goodbye.');
      break;
    }
    if (user === '/memories') {
      state = await wake(home, sessionId);
      for (const m of state.memories) console.log(m.id + ' [' + (m.memory_type || 'significant') + ', weight ' + m.weight + (m.mentions > 1 ? ', mentioned in ' + m.mentions + ' sessions' : '') + '] ' + m.summary);
      continue;
    }
    if (user === '/littlethings' || user.startsWith('/littlethings ')) {
      const option = user.slice('/littlethings'.length).trim();
      if (!option) { console.log('Everyday memory capture: ' + ((await littleThingsEnabled(home)) ? 'ON' : 'OFF')); continue; }
      if (!['on','off'].includes(option)) { console.log('Use /littlethings on or /littlethings off'); continue; }
      await setLittleThingsEnabled(home, option === 'on');
      console.log('Everyday memory capture is now ' + option.toUpperCase() + '. Existing memories and normal session logs are unchanged.');
      continue;
    }
    if (user === '/reflect') {
      state = await wake(home, sessionId);
      if (state.status === 'DEGRADED') { console.log('Cannot reflect: wake degraded.'); continue; }
      if (state.memories.length < 2) { console.log('Not enough attributed memories to investigate a pattern.'); continue; }
      try {
        const guide = 'Examine the supplied distinct saved memory records only. Return ONLY a JSON object with fields: mode ("pattern" or "none"), insight (15-500 characters), evidence_ids (array of exactly the real IDs you used), confidence (number 0..1). Pattern mode needs 2 or more cited memory IDs. If nothing meaningfully connects, choose mode none and explain that no supported connection was found. Do not invent events, motives, consciousness, or hidden experiences. Reflections are provisional, not memories or instructions.';
        const source = state.memories.slice(-12).map(m => ({id:m.id,summary:m.summary,origin:m.source || 'conversation'}));
        const response = await ollama([{role:'system',content:guide},{role:'user',content:JSON.stringify(source)}], 'json');
        const reflection = await recordReflection(home, JSON.parse(response.replace(/^```(?:json)?\s*|\s*```$/g,'')));
        console.log('[Reflection verified: ' + reflection.mode + '; confidence ' + reflection.confidence + ']');
        console.log(reflection.insight);
      } catch(e) { console.log('[Reflection not recorded: ' + e.message + ']'); }
      continue;
    }
    if (user.startsWith('/correct ')) {
      const match = user.match(/^\/correct\s+([0-9a-f-]{36})\s+(.+)$/i);
      if (!match) { console.log('Usage: /correct <memory-id> <new wording>'); continue; }
      try { const m = await correctMemory(home,match[1],match[2]); console.log('Correction verified: ' + m.summary); }
      catch(e) { console.log('Not corrected: ' + e.message); }
      continue;
    }
    state = await wake(home, sessionId, user);
    if (state.status === 'DEGRADED') { console.log('Continuity degraded; stopping.'); break; }
    const messages = [
      {role:'system',content:systemPrompt(state,teaching,user)},
      ...turns.slice(-8).flatMap(t => [{role:'user',content:t.user},{role:'assistant',content:t.assistant}]),
      {role:'user',content:user}
    ];
    let reply;
    try { reply = await ollama(messages); }
    catch(e) { console.log('Model error — no successful exchange recorded: ' + e.message); continue; }
    console.log('\n' + state.identity.name + ': ' + reply + '\n');
    await recordTurn(home,sessionId,user,reply);
    turns.push({user,assistant:reply});
    try {
      const candidate = await proposeMemory(user,await littleThingsEnabled(home));
      const result = await saveCandidate(home,candidate,user,sessionId);
      if (result.saved) console.log('[Memory saved and read back: ' + result.memory.id + ']');
      if (result.reinforced) console.log('[An everyday detail came up again; prior memory read back: ' + result.memory.id + ']');
      if (!result.saved && !result.reinforced) console.log('[Memory review ' + result.outcome + ': ' + result.reason + ']');
    } catch(e) { console.log('[Memory review incomplete — no save claimed: ' + e.message + ']'); }
  }
}
main().catch(e => { console.error('Stopped: ' + e.message); process.exitCode = 1; }).finally(()=>rl.close());

