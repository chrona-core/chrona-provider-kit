import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiProvider, createPiSessions } from "./pi-provider";
import { previewTemplate } from './pi-template';
import { launchPiProcess } from "./pi-process";
import { PiRawRecords } from './pi-native';
import * as output from '../../../shell/output';
import type { ProviderRunInput } from "../../../../internal/contracts/src/steward/index";
import { buildProcessHelper } from "../../../../internal/process/packages/process/scripts/build-helper";

const darwin = process.platform === "darwin";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

/** Every executable is synthetic; no installed Pi, credentials, model or QQ. */
async function fixture(mode = "normal") {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "chrona-pi-lifecycle-")));
  const agentDir = await realpath(await mkdtemp(join(tmpdir(), "chrona-pi-private-")));
  directories.push(cwd, agentDir);
  const command = join(cwd, "fake-pi"), extension = join(cwd, "bridge.ts"), web = join(cwd, "web.ts");
  await writeFile(extension, ""); await writeFile(web, "");
  await writeFile(command, `#!${process.execPath}
import {appendFileSync,writeFileSync} from 'node:fs';
const mode=${JSON.stringify(mode)};
const transport=${JSON.stringify(import.meta.resolve("@chrona-org/sdk/transport"))};
let binding, previousBinding, tools;
if(mode==='bound-tools'&&process.env.CHRONA_TOOL_CHANNEL){
 const {connectLoopbackChannel}=await import(transport);
 tools=connectLoopbackChannel({endpoint:process.env.CHRONA_TOOL_CHANNEL,token:process.env.CHRONA_TOOL_CHANNEL_TOKEN,onMessage(message){
  if('binding' in message){
   // The initial acknowledgement waits for Pi's session_start handlers.
   if(binding===undefined)Bun.sleepSync(1200);
   binding=message.binding;tools.send({bound:binding});
  }
  if(message.output){
   if(message.id==='stale')mark('stale-authorized');else mark('tool-'+message.output);
  }
 }});
 await tools.ready;
}
if(process.argv.includes('--version')){if(mode==='slow-version')await Bun.sleep(90);console.log(mode==='bad-version'?'9.9.9':mode==='version-1.3'?'1.3.0':mode==='version-1.4'?'1.4.0':mode==='version-1.5.2'?'1.5.2':'0.85.0');process.exit(0)}
writeFileSync('launch.json',JSON.stringify({args:process.argv.slice(2),agentDir:process.env.PI_CODING_AGENT_DIR,pid:process.pid}));
let streaming=false,compacting=false,queued=0,cycle=0,delayedState=false;
const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
const reply=(c,data={})=>emit({id:c.id,type:'response',command:c.type,success:true,data});
const mark=name=>writeFileSync(name,'true');
const end=()=>{streaming=false;emit({type:'agent_end'});mark('settled-'+cycle);emit({type:'agent_settled',aborted:mode==='aborted-settled'})};
function run(){
 streaming=true;cycle++;emit({type:'agent_start'});
 if(tools){
  const request={name:'m_test',args:{},key:'fixture'};
  if(previousBinding)tools.send({id:'stale',binding:previousBinding,request});
  tools.send({id:'current',binding,request});previousBinding=binding;
 }
 if(mode==='tool-hang'){emit({type:'tool_execution_start',toolName:'bash'});return;}
 if(mode.startsWith('async-subagents')&&cycle===1){
  for(const asyncId of ['one','two']) emit({type:'tool_execution_end',toolName:'subagent',result:{details:{mode:'single',asyncId}},isError:false});
  end();
  if(mode==='async-subagents-wait')return;
  setTimeout(()=>{
   streaming=true;cycle++;emit({type:'agent_start'});
   emit({type:'message_start',message:{customType:'subagent_supervisor_request'}});
   end();
  },40);
  setTimeout(()=>{
   streaming=true;cycle++;emit({type:'agent_start'});
   emit({type:'message_start',message:{customType:'subagent-notify',details:{runs:[{runId:'one'},{runId:'two'}]}}});
   end();
  },80);
  return;
 }
 if(['queued','clear-error','clear-hang','commands'].includes(mode))return;
 if(mode.startsWith('ui-')){emit({type:'extension_ui_request',id:'fixture-ui',method:mode.slice(3),title:'Fixture only'});return;}
 setTimeout(()=>{
  streaming=false;emit({type:'agent_end',messages:[],willRetry:mode==='recovery-gap'||mode==='retry-gap'});
  if(mode==='unsettled-exit'){setTimeout(()=>process.exit(0),130);return;}
  if(mode==='settled-gap'){setTimeout(()=>{mark('settled-'+cycle);emit({type:'agent_settled'})},130);return;}
  if(mode==='recovery-gap'||mode==='retry-gap'){
   emit({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'Recoverable synthetic error'}});
   setTimeout(()=>{compacting=true;emit({type:mode==='recovery-gap'?'compaction_start':'auto_retry_start'})},50);
   setTimeout(()=>{compacting=false;emit({type:mode==='recovery-gap'?'compaction_end':'auto_retry_end',willRetry:true});streaming=true;emit({type:'agent_start'});mark('recovered')},90);
   setTimeout(end,130);return;
  }
  mark('settled-'+cycle);emit({type:'agent_settled',aborted:mode==='aborted-settled'});
 },30);
}
let buffer='';process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{buffer+=chunk;let n;while((n=buffer.indexOf('\\n'))!==-1){
 const c=JSON.parse(buffer.slice(0,n));buffer=buffer.slice(n+1);appendFileSync('commands.jsonl',JSON.stringify(c)+'\\n');
 if(c.type==='get_state'){
  const state={sessionId:'fixture-session',isStreaming:streaming,isCompacting:compacting,pendingMessageCount:queued};
  if(mode==='busy-compacting')state.isCompacting=true;
  if(mode==='busy-queued')state.pendingMessageCount=1;
  if(mode==='busy-streaming')state.isStreaming=true;
  if(mode==='state-injection'&&cycle===1&&!streaming&&!delayedState){delayedState=true;setTimeout(()=>reply(c,state),110)}else reply(c,state);
 }
 if(c.type==='get_session_stats')reply(c);
 if(c.type==='compact'){
  emit({type:'compaction_start',reason:'manual'});
  const result={summary:'kept',firstKeptEntryId:'recent',tokensBefore:2000,estimatedTokensAfter:500,usage:{input:1800,output:300}};
  emit({type:'compaction_end',result,reason:'manual'});
  reply(c,result);
 }
 if(c.type==='get_commands'){
  if(mode==='metadata-hang')continue;
  if(mode==='busy-preflight'){emit({type:'compaction_start'});emit({type:'compaction_end'});}
  if(mode.startsWith('busy-')){reply(c,{commands:[{name:'checks',source:'extension'}]});continue;}
  if(mode==='directory-limit'){
   reply(c,{commands:[{name:'compact',source:'extension'},...Array.from({length:2049},(_,index)=>({name:index.toString(36),source:'skill'}))]});continue;
  }
  if(mode==='commands'){
   reply(c,{commands:[
    {name:'skill:review',source:'skill',sourceInfo:{path:'/private/SKILL.md'},description:'Review changes'},
    {name:'checks',source:'extension',path:'/private/checks.ts',description:'Uses synthetic-run-token'},
    {name:'fix-tests',source:'prompt',template:'Do not display this template'},
    {name:'settings',source:'builtin'},
    {name:'/private/file',source:'extension'},
    ...Array.from({length:200},(_,index)=>({name:'example-'+index,source:'prompt',description:'測'.repeat(500)}))
   ]});continue;
  }
  const commands=mode==='unexpected-command'?[{name:'foreign',source:'extension',path:'/not-approved.ts'}]:mode==='trusted-command'?[{name:'websearch',source:'extension',sourceInfo:{path:${JSON.stringify(web)}}}]:mode==='trusted-command-legacy'?[{name:'websearch',source:'extension',path:${JSON.stringify(web)}}]:[];
  reply(c,{commands});
 }
 if(c.type==='prompt'){
  if(mode==='commands' && c.message==='/checks now'){reply(c,{disposition:'handled'});continue;}
  if(mode==='extension-wake'&&cycle===1){
   // An extension starts a turn after the warm lease's idle snapshot.
   streaming=true;cycle++;emit({type:'agent_start'});
   if(c.streamingBehavior!=='followUp'){
    emit({id:c.id,type:'response',command:c.type,success:false,error:"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."});
    continue;
   }
   queued++;reply(c,{disposition:'queued'});
   setTimeout(()=>{
    streaming=false;emit({type:'agent_end'});mark('settled-extension');
    queued--;run();
   },30);
   continue;
  }
  reply(c);if(streaming&&c.streamingBehavior)queued++;else run();
 }
 if(c.type==='follow_up'||c.type==='steer'){queued++;reply(c);}
 if(c.type==='clear_queue'){
  if(mode==='clear-hang')continue;
  if(mode==='clear-error'){emit({id:c.id,type:'response',command:c.type,success:false,error:'Synthetic refusal'});continue;}
  queued=0;reply(c,{steering:[],followUp:[]});
 }
 if(c.type==='abort'){if(queued)mark('restarted-queued');reply(c);emit({type:'agent_settled',aborted:true});}
}});
process.stdin.on('end',()=>{setTimeout(()=>{mark('last-write');process.exit(0)},mode==='late-exit'?70:0)});
`, { mode: 0o755 });
  const options = { command, agentDir, expectedVersion: "0.85.0", chronaExtension: extension, webExtension: web, agentUrl: "http://127.0.0.1:1234/api/steward-agent" };
  const input: ProviderRunInput = { runId: "fixture", token: "synthetic-run-token", lane: "foreground", cwd, sessionDir: join(cwd, "sessions"), sessionId: null, systemPrompt: "Fixture instructions", resources: "configured", prompt: "Synthetic subprocess only", deadline: new Date(Date.now() + 3000) };
  const commands = async (): Promise<{ type: string }[]> => { try { return (await readFile(join(cwd, "commands.jsonl"), "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); } catch { return []; } };
  const marked = async (name: string) => { try { await readFile(join(cwd, name)); return true; } catch { return false; } };
  return { cwd, agentDir, options, input, commands, marked, provider: createPiProvider(options) };
}
async function until(predicate: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await Bun.sleep(10); }
  throw new Error("Fixture did not reach required state");
}

test('[CHAT-093] provider extension can handle a command without starting a model turn', async () => {
  const f = await fixture('commands');
  const result = await f.provider.start({...f.input, providerOptions:{command:'checks'}, prompt:'/checks now'}).done;
  expect(result.outcome).toBe('finished');
  expect((await f.commands()).filter(c => c.type === 'prompt')).toMatchObject([{message:'/checks now'}]);
});

const events: NonNullable<ProviderRunInput['events']> = {
  async progress() {}, async resources() {}, async usage() {}, async question() { return { decision: 'cancel' }; },
};

async function sessionFixture(mode: string) {
  const f = await fixture(mode);
  await mkdir(f.input.sessionDir);
  const prefix = JSON.stringify({type:'session',id:'fixture-session',cwd:f.cwd}) + '\n';
  await writeFile(join(f.input.sessionDir, 'fixture.jsonl'), prefix + [
    {type:'message', id:'old', message:{role:'assistant', content:'before'}},
    {type:'message', id:'recent', message:{role:'user', content:'after'}},
  ].map(item => JSON.stringify(item)).join('\n') + '\n');
  return { ...f, prefix, input: { ...f.input, sessionId: 'fixture-session' } };
}

test('[CHAT-093] [CHAT-094] manual session command sends only compact and settles without an assistant turn', async () => {
  const f = await sessionFixture('manual');
  const records: unknown[] = [];
  const result = await f.provider.start({...f.input, providerOptions:{command:'compact'},
    prompt:'/compact keep details', events:{...events, async session(value){records.push(value);} }}).done;
  expect(result.outcome).toBe('finished');
  const commands = await f.commands();
  expect(commands.filter(c => c.type === 'compact')).toMatchObject([{customInstructions:'keep details'}]);
  expect(commands.some(c => c.type === 'prompt')).toBe(false);
  expect(records).toMatchObject([{type:'commands'}, {type:'compaction',state:'running'},
    {state:'completed', lastMessageId:'fixture.jsonl:' + Buffer.byteLength(f.prefix), inputTokens:1800, outputTokens:300}]);
});

test.each(['busy-compacting', 'busy-queued', 'busy-streaming', 'busy-preflight'])(
  '[CHAT-093] session commands reject a busy or stale Pi snapshot (%s)', async mode => {
    const f = await sessionFixture(mode);
    const command = mode === 'busy-queued' || mode === 'busy-streaming' ? 'checks' : 'compact';
    const result = await f.provider.start({ ...f.input, providerOptions: { command }, prompt: `/${command}` }).done;
    expect(result).toMatchObject({ outcome: 'failed', error: expect.stringContaining('idle') });
    expect((await f.commands()).some(c => c.type === 'prompt' || c.type === 'compact')).toBe(false);
  });

test('[CHAT-093] session commands exclude builtins and reject unpublished entries while v1 retains its byte limit', async () => {
  const f = await fixture('directory-limit');
  const command = (2048).toString(36);
  let names: string[] = [], v1Count: number | undefined;
  const run = f.provider.start({ ...f.input, providerOptions: { command }, prompt: `/${command}`,
    events: { ...events, async session(value) {
      if (value.type !== 'commands') return;
      names = value.commands.map(item => item.name);
      v1Count = run.commands()?.commands.length;
    } },
  });
  expect(await run.done).toMatchObject({ outcome: 'failed', error: expect.stringContaining('no longer available') });
  expect(v1Count).toBe(2050);
  expect(names).toHaveLength(2048);
  expect(names.at(-1)).toBe((2047).toString(36));
  expect(names).not.toContain('compact');
  expect(names).not.toContain(command);
  expect((await f.commands()).some(c => c.type === 'prompt')).toBe(false);
});

test.each(['reject', 'timeout', 'raw'])('[CHAT-094] session and diagnostic failures still close both streams once (%s)', async mode => {
  const f = await sessionFixture('manual');
  const pending = Promise.withResolvers<void>();
  const stream = output.createOutput(async () => {}, () => {});
  const closeOutput = spyOn(stream, 'close');
  const factory = spyOn(output, 'createOutput').mockReturnValue(stream);
  const closeRaw = spyOn(PiRawRecords.prototype, 'close');
  const diagnostics = spyOn(console, 'error').mockImplementation(() => {});
  if (mode !== 'reject') closeRaw.mockRejectedValue(new Error(`fixture raw failure ${f.input.token}`));
  if (mode === 'timeout') closeOutput.mockRejectedValue(new Error('fixture output failure token=fixture-value'));
  const schedule = globalThis.setTimeout;
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(Object.assign((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...values] = args;
    return schedule(callback, delay === 30_000 ? 0 : delay, ...values);
  }, schedule));
  const received: string[] = [];
  try {
    const result = await f.provider.start({ ...f.input, prompt: '/compact', providerOptions: { command: 'compact' },
      events: { ...events, async raw() {}, async output() {}, async session(value) {
        received.push(value.type);
        if (mode === 'reject' && value.type === 'commands') throw new Error(`fixture rejection ${f.input.token} Bearer fixture-value`);
        if (mode === 'timeout') await pending.promise;
      } },
    }).done;
    expect(result).toMatchObject({ outcome: 'failed', error: mode === 'raw' ? 'fixture raw failure [redacted]'
      : mode === 'timeout' ? 'Pi session event delivery timed out' : 'Pi session event delivery failed: fixture rejection [redacted] [redacted]' });
    const logs = diagnostics.mock.calls.map(([line]) => JSON.parse(line));
    expect(JSON.stringify(logs)).not.toContain(f.input.token);
    expect(JSON.stringify(logs)).not.toContain('fixture-value');
    if (mode === 'timeout') expect(logs).toMatchObject([
      { event: 'session_delivery_timeout' },
      { event: 'raw_close_failed', error: expect.stringContaining('fixture raw failure') },
      { event: 'output_close_failed', error: expect.stringContaining('fixture output failure') },
    ]);
    if (mode === 'reject') expect(logs).toMatchObject([{ event: 'session_delivery_failed', error: expect.stringContaining('fixture rejection') }]);
    expect(closeRaw).toHaveBeenCalledTimes(1);
    expect(closeOutput).toHaveBeenCalledTimes(1);
    pending.resolve();
    await Bun.sleep(0);
    expect(received).toEqual(mode === 'timeout' ? ['commands'] : ['commands', 'compaction', 'compaction']);
  } finally {
    pending.resolve();
    diagnostics.mockRestore(); timer.mockRestore(); closeRaw.mockRestore(); factory.mockRestore(); closeOutput.mockRestore();
  }
});

test.each(["settled-gap", "recovery-gap", "retry-gap"])("waits for session settlement across %s", async mode => {
  const f = await fixture(mode);
  expect((await f.provider.start(f.input).done).outcome).toBe("finished");
  expect(await f.marked("settled-1")).toBe(true);
  if (mode !== "settled-gap") expect(await f.marked("recovered")).toBe(true);
});
test.skipIf(darwin)("reuses an idle Pi CLI and binds only the current Run's tool callback", async () => {
  const f = await fixture("bound-tools");
  await mkdir(f.input.sessionDir);
  await writeFile(join(f.input.sessionDir, "fixture.jsonl"), JSON.stringify({ type: "session", id: "fixture-session", cwd: f.cwd }) + "\n");
  const sessions = createPiSessions();
  const launches: boolean[] = [];
  const options = { ...f.options, launch(input: Parameters<typeof launchPiProcess>[0]) {
    launches.push(input.args.includes("--version"));
    return launchPiProcess(input);
  } };
  const modelTool = { name: "m_test", description: "test", parameters: { type: "object" } };
  const calls: string[] = [];
  const run = (id: string, sessionId: string | null) => sessions.createProvider(options).start({ ...f.input,
    runId: id, sessionId, tools: [{ ...modelTool, reference: crypto.randomUUID() }],
    async callTool() { calls.push(id); return id; },
  }).done;
  try {
    const first = await run("first", null);
    expect(first).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    expect(await f.marked("last-write")).toBe(false);
    const second = await run("second", first.sessionId);
    expect(second).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    expect(await f.marked("settled-2")).toBe(true);
    expect(launches).toEqual([true, false, true]);
    expect(calls).toEqual(["first", "second"]);
    expect(await f.marked("stale-authorized")).toBe(false);
    expect(await f.marked("last-write")).toBe(false);
  } finally { await sessions.close(); }
});

test.skipIf(darwin)("[PKIT-015] the same Pi process handles a native async wake and the next prompt", async () => {
  const f = await fixture("async-subagents"), sessions = createPiSessions();
  await mkdir(f.input.sessionDir);
  await writeFile(join(f.input.sessionDir, "fixture.jsonl"), JSON.stringify({ type: "session", id: "fixture-session", cwd: f.cwd }) + "\n");
  const readPid = async () => JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8")).pid as number;
  const provider = sessions.createProvider(f.options);
  try {
    const handle = provider.start(f.input);
    await until(() => f.marked("settled-1"));
    const pid = await readPid();
    expect(() => process.kill(pid, 0)).not.toThrow();
    const first = await handle.done;
    expect(first).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    expect(await f.marked("settled-3")).toBe(true);
    const next = await provider.start({ ...f.input, runId: "follow-up", sessionId: first.sessionId }).done;
    expect(next).toMatchObject({ outcome: "finished", sessionId: first.sessionId, stopEvidence: "provider_idle" });
    expect(await f.marked("settled-4")).toBe(true);
    expect(await readPid()).toBe(pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
  } finally { await sessions.close(); }
});

test("[PKIT-017] explicit cancellation closes Pi while it is waiting for a native async subagent", async () => {
  const f = await fixture("async-subagents-wait"), sessions = createPiSessions();
  try {
    const handle = sessions.createProvider(f.options).start(f.input);
    await until(() => f.marked("settled-1"));
    await handle.abort();
    expect(await handle.done).toMatchObject({ outcome: "failed" });
    expect(await f.marked("last-write")).toBe(true);
  } finally { await sessions.close(); }
});

test.skipIf(darwin)("[PKIT-016] local and remote session pools close a Pi process after the idle grace period", async () => {
  const f = await fixture(), sessions = createPiSessions();
  const schedule = globalThis.setTimeout;
  const accelerated = Object.assign((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...values] = args;
    return schedule(callback, delay === 120_000 ? 30 : delay, ...values);
  }, schedule);
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(accelerated);
  try {
    expect(await sessions.createProvider(f.options).start(f.input).done).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    expect(await f.marked("last-write")).toBe(false);
    const { pid } = JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8")) as { pid: number };
    await until(async () => {
      try { process.kill(pid, 0); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
    });
  } finally { timer.mockRestore(); await sessions.close(); }
});

test.skipIf(darwin)("a prompt on a reused Pi session runs after an extension wake", async () => {
  const f = await fixture("extension-wake");
  await mkdir(f.input.sessionDir);
  await writeFile(join(f.input.sessionDir, "fixture.jsonl"), JSON.stringify({ type: "session", id: "fixture-session", cwd: f.cwd }) + "\n");
  const sessions = createPiSessions();
  const provider = sessions.createProvider(f.options);
  try {
    const first = await provider.start(f.input).done;
    expect(first).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    const second = await provider.start({ ...f.input, runId: "second", sessionId: first.sessionId, prompt: "User follow-up" }).done;
    expect(second).toMatchObject({ outcome: "finished", stopEvidence: "provider_idle" });
    expect(await f.marked("settled-extension")).toBe(true);
    expect(await f.marked("settled-3")).toBe(true);
    expect((await f.commands()).filter(c => c.type === "prompt")).toEqual([
      expect.objectContaining({ message: f.input.prompt }),
      expect.objectContaining({ message: "User follow-up", streamingBehavior: "followUp" }),
    ]);
  } finally { await sessions.close(); }
});

test.skipIf(!darwin)("[PKIT-015] [PKIT-016] macOS Pi settles after native stop and resumes from disk in a new process", async () => {
  const f = await fixture();
  await mkdir(f.input.sessionDir);
  await writeFile(join(f.input.sessionDir, "fixture.jsonl"), JSON.stringify({ type: "session", id: "fixture-session", cwd: f.cwd }) + "\n");
  const sessions = createPiSessions();
  const provider = sessions.createProvider({ ...f.options, processHelper: buildProcessHelper(join(f.cwd, "guardian")) });
  const readPid = async () => JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8")).pid as number;
  try {
    const first = await provider.start(f.input).done;
    expect(first).toEqual({ outcome: "finished", sessionId: "fixture-session", error: null });
    const firstPid = await readPid();
    expect(() => process.kill(firstPid, 0)).toThrow();
    expect(await sessions.stopIdle(f.input.runId)).toBe(false);
    const second = await provider.start({ ...f.input, runId: "resume", sessionId: first.sessionId }).done;
    expect(second).toEqual(first);
    const secondPid = await readPid();
    expect(secondPid).not.toBe(firstPid);
    expect(() => process.kill(secondPid, 0)).toThrow();
  } finally { await sessions.close(); }
});

test("a new injection invalidates a delayed completion snapshot", async () => {
  const f = await fixture("state-injection"), handle = f.provider.start(f.input);
  await until(async () => (await f.commands()).filter(c => c.type === "get_state").length >= 2);
  await handle.inject("Latest persisted input");
  expect((await handle.done).outcome).toBe("finished");
  expect(await f.marked("settled-2")).toBe(true);
});
test("aborted settlement is not success and EOF without settlement is failure", async () => {
  for (const mode of ["aborted-settled", "unsettled-exit"]) {
    const f = await fixture(mode);
    expect((await f.provider.start(f.input).done).outcome).toBe("failed");
  }
});
test("a trusted launcher withholds done until owned process closure is confirmed", async () => {
  const f = await fixture();
  let confirm!: () => void;
  const proof = new Promise<void>(resolveProof => { confirm = resolveProof; });
  const provider = createPiProvider({ ...f.options, launch(input) {
    const process = launchPiProcess(input);
    if (input.args.includes("--version")) return process;
    return { ...process, closed: process.closed.then(async exit => { await proof; return exit; }) };
  } });
  const handle = provider.start(f.input);
  let completed = false;
  const done = handle.done.then(result => { completed = true; return result; });
  try {
    await until(() => f.marked("last-write"));
    await Bun.sleep(20);
    expect(completed).toBe(false);
  } finally { confirm(); }
  expect((await done).outcome).toBe("finished");
});

test("unknown launcher closure rejects done instead of publishing stopped completion", async () => {
  const f = await fixture();
  const uncertainty = new Error("Owned cgroup identity could not be verified");
  let profile = "";
  const provider = createPiProvider({ ...f.options, launch(input) {
    const process = launchPiProcess(input);
    if (input.args.includes("--version")) return process;
    profile = input.env.PI_CODING_AGENT_DIR!;
    return { ...process, closed: process.closed.then(() => { throw uncertainty; }) };
  } });
  const handle = provider.start(f.input);
  await expect(handle.done).rejects.toBe(uncertainty);
  expect(await f.marked("last-write")).toBe(true);
  await expect(handle.abort()).rejects.toBe(uncertainty);
  expect(profile).toBe(f.agentDir);
  expect((await stat(profile)).isDirectory()).toBe(true);
  expect(await readdir(profile)).toEqual([]);
});

test("done waits for the child's final write and exit", async () => {
  const f = await fixture("late-exit");
  expect((await f.provider.start(f.input).done).outcome).toBe("finished");
  expect(await f.marked("last-write")).toBe(true);
});
test.each(["queued", "clear-error", "clear-hang"])("cancel clears queues first or closes without reactivating them: %s", async mode => {
  const f = await fixture(mode), handle = f.provider.start(f.input);
  await until(async () => (await f.commands()).some(c => c.type === "prompt"));
  await handle.inject("Already persisted by Chrona");
  const cancelled = handle.abort();
  await expect(handle.inject("Too late")).rejects.toThrow();
  await cancelled;
  const commands = (await f.commands()).map(c => c.type);
  expect(commands).toContain("clear_queue");
  if (mode === "queued") expect(commands.indexOf("clear_queue")).toBeLessThan(commands.indexOf("abort"));
  else expect(commands).not.toContain("abort");
  expect(await f.marked("restarted-queued")).toBe(false);
  expect(await f.marked("last-write")).toBe(true);
});
test("deadline uses the same queue clearing without relabelling it as an explicit cancel", async () => {
  const f = await fixture("queued"), handle = f.provider.start({ ...f.input, deadline: new Date(Date.now() + 350) });
  await until(async () => (await f.commands()).some(c => c.type === "prompt"));
  await handle.inject("Persisted before timeout");
  expect((await handle.done).outcome).toBe("timed_out");
  expect((await f.commands()).map(c => c.type)).toContain("clear_queue");
  expect(await f.marked("restarted-queued")).toBe(false);
});
test("a Run without a deadline can finish normally", async () => {
  const f = await fixture();
  expect((await f.provider.start({ ...f.input, deadline: null }).done).outcome).toBe("finished");
  expect(await f.marked("settled-1")).toBe(true);
});
test("a silent Run without a deadline has no default idle cancellation and remains cancellable", async () => {
  const f = await fixture("queued");
  // Accelerate the former five-minute watchdog so this regression stays offline and fast.
  const schedule = globalThis.setTimeout;
  const accelerated = Object.assign((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...values] = args;
    return schedule(callback, delay === 300_000 ? 40 : delay, ...values);
  }, schedule);
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(accelerated);
  const handle = f.provider.start({ ...f.input, deadline: null });
  let completed = false;
  void handle.done.then(() => { completed = true; });
  try {
    await until(async () => (await f.commands()).some(c => c.type === "prompt"));
    await Bun.sleep(150);
    expect(completed).toBe(false);
    await handle.inject("Persisted input during an unlimited Run");
    expect((await f.commands()).map(c => c.type)).not.toContain("clear_queue");
  } finally {
    timer.mockRestore();
    await handle.abort();
  }
  expect(await handle.done).toMatchObject({ outcome: "failed", error: "Pi run aborted" });
  expect((await f.commands()).map(c => c.type)).toContain("clear_queue");
  expect(await f.marked("last-write")).toBe(true);
});
test("a deadline beyond the timer range rearms instead of expiring early", async () => {
  const f = await fixture("queued"), schedule = globalThis.setTimeout;
  let chunks = 0, completed = false;
  const accelerated = Object.assign((...args: Parameters<typeof setTimeout>) => {
    const [callback, delay, ...values] = args;
    if (delay === 2_147_483_647) chunks++;
    return schedule(callback, delay === 2_147_483_647 ? 40 : delay, ...values);
  }, schedule);
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(accelerated);
  const handle = f.provider.start({ ...f.input, deadline: new Date(Date.now() + 31_536_000_000) });
  void handle.done.then(() => { completed = true; });
  try {
    await until(async () => (await f.commands()).some(c => c.type === "prompt"));
    await Bun.sleep(130);
    expect(chunks).toBeGreaterThan(1);
    expect(completed).toBe(false);
    await handle.inject("Still within the explicit deadline");
  } finally { timer.mockRestore(); await handle.abort(); }
  expect((await handle.done).outcome).toBe("failed");
});
test("an explicit idle timeout still cancels a Run without a deadline", async () => {
  const f = await fixture("queued");
  const handle = createPiProvider({ ...f.options, idleTimeoutMs: 100 }).start({ ...f.input, deadline: null });
  expect(await handle.done).toMatchObject({ outcome: "timed_out", error: expect.stringContaining("Pi produced no output") });
  expect((await f.commands()).map(c => c.type)).toContain("clear_queue");
  expect(await f.marked("last-write")).toBe(true);
});
test("a silent model turn ends on the idle timeout, long before the deadline", async () => {
  const f = await fixture("queued"), started = Date.now();
  const result = await createPiProvider({ ...f.options, idleTimeoutMs: 200 }).start(f.input).done;
  expect(result).toMatchObject({ outcome: "timed_out", error: expect.stringContaining("Pi produced no output for 0s") });
  expect(Date.now() - started).toBeLessThan(2000);
  expect((await f.commands()).map(c => c.type)).toContain("clear_queue");
});
test("a long-running tool is not cut by the idle timeout", async () => {
  const f = await fixture("tool-hang");
  const result = await createPiProvider({ ...f.options, idleTimeoutMs: 100 }).start({ ...f.input, deadline: new Date(Date.now() + 700) }).done;
  expect(result).toMatchObject({ outcome: "timed_out", error: expect.stringContaining("Pi deadline exceeded") });
});
test("cancellation during preflight cannot start a late child", async () => {
  const f = await fixture("slow-version"), handle = f.provider.start(f.input);
  await handle.abort();
  expect((await handle.done).outcome).toBe("failed");
  expect(await f.marked("launch.json")).toBe(false);
});
test("cancel interrupts a stuck metadata handshake and rejects waiting injections", async () => {
  const f = await fixture("metadata-hang"), handle = f.provider.start(f.input);
  const injection = handle.inject("Must not bypass metadata").then(() => false, () => true);
  await until(async () => (await f.commands()).some(c => c.type === "get_commands"));
  await handle.abort(); expect(await injection).toBe(true);
  expect((await handle.done).outcome).toBe("failed");
  expect((await f.commands()).some(c => c.type === "prompt")).toBe(false);
});
test('[CHAT-088] [PKIT-032] preview reads only a unique bounded registered template under the selected profile or project', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-template-')));
  try {
    const profile = join(root, 'profile');
    const project = join(root, 'project');
    const prompt = (path: string) => ({ source: 'prompt', name: 'weekly', sourceInfo: { path } });
    for (const dir of [join(profile, 'prompts'), join(project, '.pi', 'prompts')]) {
      await mkdir(dir, { recursive: true });
      const path = join(dir, 'weekly.md');
      const read = (list: unknown[] = [prompt(path)]) => previewTemplate(list, profile, project, 'weekly');
      await writeFile(path, '---\ndescription: Test\n---\nReview $1');
      expect(await read()).toBe('Review $1');
      expect(await read([prompt(path), prompt(path)])).toBeNull();
      expect(await read([{ ...prompt(path), source: 'extension' }])).toBeNull();
      await writeFile(path, 'x'.repeat(16001));
      expect(await read()).toBeNull();
      await rm(path);
      const outside = join(root, 'weekly.md');
      await writeFile(outside, 'outside');
      await symlink(outside, path);
      expect(await read()).toBeNull();
      expect(await read([prompt(outside)])).toBeNull();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("[CHAT-080] Pi exposes a bounded command directory from the active Run without new RPCs", async () => {
  const f = await fixture("commands"), run = f.provider.start(f.input);
  try {
    expect(run.commands()).toBeNull();
    await until(async () => (await f.commands()).some(command => command.type === "prompt"));
    const data = run.commands()!;
    expect(data.commands.slice(0, 3)).toEqual([
      { name: "skill:review", source: "skill", description: "Review changes" },
      { name: "checks", source: "extension", description: "Uses [redacted]" },
      { name: "fix-tests", source: "prompt" },
    ]);
    expect(data.commands.slice(3).every(command => command.name.startsWith("example-"))).toBe(true);
    expect(data.commands.length).toBeGreaterThan(3);
    expect(data.commands.length).toBeLessThan(203);
    expect(Buffer.byteLength(JSON.stringify({ query: "commands", version: 1, data }))).toBeLessThanOrEqual(65_536);
    expect(run.commands()).toEqual(data);
    expect((await f.commands()).map(command => command.type)).toEqual(["get_state", "get_commands", "prompt"]);
  } finally { await run.abort(); }
  await run.done;
  expect(run.commands()).toBeNull();
});
test("uses the selected user profile without overriding resource approval", async () => {
  const f = await fixture();
  expect((await f.provider.start(f.input).done).outcome).toBe("finished");
  const launch = JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8"));
  expect(launch.agentDir).toBe(f.agentDir);
  expect(launch.args).not.toContain("--no-approve");
  expect((await f.commands()).map(c => c.type)).not.toContain("set_auto_retry");
  expect((await f.commands()).map(c => c.type)).not.toContain("set_auto_compaction");
});
test.each(["unexpected-command", "trusted-command", "trusted-command-legacy"])("accepts full selected user resources including %s", async mode => {
  for (const resources of ["minimal", "configured"] as const) {
    const f = await fixture(mode);
    expect((await f.provider.start({ ...f.input, resources }).done).outcome).toBe("finished");
    const commands = (await f.commands()).map(c => c.type);
    expect(commands).toContain("get_commands");
    expect(commands.filter(type => type === "prompt")).toHaveLength(1);
    expect(commands).not.toContain("set_auto_retry");
    expect(commands).not.toContain("set_auto_compaction");
    const launch = JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8"));
    expect(launch.agentDir).toBe(f.agentDir);
    expect(launch.args).toContain(f.options.webExtension);
    for (const flag of ["--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--tools"]) expect(launch.args).not.toContain(flag);
  }
});
test("[PKIT-012] rejects an unsupported installed version before model work", async () => {
  const f = await fixture("bad-version");
  expect((await f.provider.health()).available).toBe(false);
  expect((await f.provider.start(f.input).done).outcome).toBe("unavailable");
  expect(await f.marked("launch.json")).toBe(false);
});
test("[PKIT-012] accepts actual supported Pi versions without matching the configured version", async () => {
  const legacy = await fixture(), modern = await fixture("version-1.3"), newer = await fixture("version-1.4");
  const defaults = await fixture("version-1.5.2");
  expect((await createPiProvider({ ...defaults.options, expectedVersion: undefined }).start(defaults.input).done).outcome).toBe("finished");
  expect((await legacy.provider.start(legacy.input).done).outcome).toBe("finished");
  expect((await createPiProvider({ ...modern.options, expectedVersion: undefined }).start(modern.input).done).outcome).toBe("finished");
  expect((await createPiProvider({ ...newer.options, expectedVersion: "1.3.0" }).start(newer.input).done).outcome).toBe("finished");
  expect((await createPiProvider({ ...newer.options, expectedVersion: "1.3.0" }).health()).available).toBe(true);
});
test("expired deadlines never start the Provider", async () => {
  const f = await fixture();
  expect((await f.provider.start({ ...f.input, deadline: new Date(Date.now() - 1) }).done).outcome).toBe("timed_out");
  expect(await f.marked("launch.json")).toBe(false);
});
test("still requires an explicit executable and rejects invalid explicit profiles", async () => {
  const f = await fixture();
  await symlink(f.options.command, join(f.cwd, "pi"));
  const previous = process.env.PATH; process.env.PATH = f.cwd;
  try {
    const provider = createPiProvider({ ...f.options, command: undefined });
    expect((await provider.health()).available).toBe(false);
    expect((await provider.start(f.input).done).outcome).toBe("unavailable");
    expect(await f.marked("launch.json")).toBe(false);
  } finally { if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous; }
  for (const agentDir of ["relative-profile", join(f.cwd, "missing")]) {
    const provider = createPiProvider({ ...f.options, agentDir });
    expect((await provider.health()).available).toBe(false);
    expect((await provider.start(f.input).done).outcome).toBe("unavailable");
  }
});
test.each(["option", "environment", "default", "missing-default"])("selects the %s user profile with a fake executable", async source => {
  const f = await fixture();
  const fakeHome = await mkdtemp(join(tmpdir(), "chrona-pi-home-"));
  directories.push(fakeHome);
  const defaultProfile = join(fakeHome, ".pi", "agent");
  if (source !== "missing-default") await mkdir(defaultProfile, { recursive: true });
  const previousHome = process.env.HOME, previousProfile = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  if (source === "default" || source === "missing-default") delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = source === "option" ? join(fakeHome, "unselected-profile") : f.agentDir;
  try {
    const provider = createPiProvider({ ...f.options, agentDir: source === "option" ? f.agentDir : undefined });
    expect((await provider.health()).available).toBe(true);
    expect((await provider.start(f.input).done).outcome).toBe("finished");
    const launch = JSON.parse(await readFile(join(f.cwd, "launch.json"), "utf8"));
    expect(launch.agentDir).toBe(source === "option" || source === "environment" ? f.agentDir : defaultProfile);
    expect(launch.args).not.toContain("--no-approve");
    if (source === "missing-default") await expect(stat(defaultProfile)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousProfile === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousProfile;
  }
});
test("refuses profile symlinks and profile/workspace overlap", async () => {
  const f = await fixture(), link = join(f.cwd, "profile-link"); await symlink(f.agentDir, link);
  for (const options of [{ agentDir: link }, { agentDir: f.cwd, workspaceRoot: f.cwd }]) {
    expect((await createPiProvider({ ...f.options, ...options }).health()).available).toBe(false);
  }
});
test.skipIf(process.platform === "win32")("uses an explicitly selected normal user profile with group-readable permissions", async () => {
  const f = await fixture(); await chmod(f.agentDir, 0o755);
  expect((await f.provider.health()).available).toBe(true);
  expect((await f.provider.start(f.input).done).outcome).toBe("finished");
  expect(await f.marked("launch.json")).toBe(true);
});
test.each(["select", "confirm", "input", "editor"])("unbridged %s fails explicitly rather than silently approving or waiting for deadline", async method => {
  const f = await fixture(`ui-${method}`);
  const result = await f.provider.start(f.input).done;
  expect(result.outcome).toBe("failed");
  expect(result.error).toContain("interaction");
  expect((await f.commands()).some(c => c.type === "extension_ui_response")).toBe(false);
});
