import test from 'node:test';
import assert from 'node:assert/strict';
import {Context} from '@deepseek-ai/cordis';
import {SessionStore} from '@deepseek-ai/dsh-session';
import {CommandRuntime} from '@deepseek-ai/dsh-commands';
import {estimateMessage} from '@deepseek-ai/dsh-token-meter/estimate';
import {createUserMessage, createAssistantMessage, createSystemMessage, createToolResultMessage} from '@deepseek-ai/dsh-llm';
import LocalCompactionEngine from '../lib/index.js';

function fixture(t) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const sessions = new SessionStore(ctx);
  const commands = new CommandRuntime(ctx);
  let llmAccesses = 0;
  const llm = new Proxy({}, {get() { llmAccesses += 1; throw new Error('test detected an LLM access'); }});
  ctx.reflect.provide('llm', llm);
  const meter = {
    estimateMessage,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => {
        const message = session.deriveEventMessage(session.eventAt(seq));
        const tokens = message ? estimateMessage(message) : 0;
        return {seq, tokens, heuristicTokens: tokens};
      });
      const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
      return {nodes, surfaceTokens, totalTokens: surfaceTokens};
    }
  };
  ctx.reflect.provide('tokenMeter', meter);
  let flushes = 0;
  let failFlush = false;
  ctx.on('session/flush', () => { flushes += 1; if (failFlush) throw new Error('fixture disk write failure'); });
  const engine = new LocalCompactionEngine(ctx, {maxChars: 5000});
  const session = sessions.create();
  let busy = false;
  const agent = {
    ctx, session, options: {},
    runMaintenance(task) {
      if (busy) throw new Error('agent is busy');
      busy = true;
      return Promise.resolve().then(() => task(new AbortController().signal)).finally(() => { busy = false; });
    }
  };
  const signal = new AbortController().signal;
  const user = text => session.append('user/message', createUserMessage({content: [{type: 'text', text}], source: {kind: 'user'}}), {surfaceOp: 'append'});
  const assistant = content => session.append('assistant/message', {message: createAssistantMessage({content, source: {provider: 'fixture', model: 'fixture'}})}, {surfaceOp: 'append'});
  const history = () => {
    session.append('system/message', {message: createSystemMessage('PINNED_LIVE_SYSTEM')}, {surfaceOp: 'append'});
    for (let index = 0; index < 20; index += 1) {
      user(`Goal ${index}: ${'原始用户消息 '.repeat(400)}`);
      assistant([{type: 'text', text: `Result ${index}: ${'原始任务结果 '.repeat(400)}`}]);
    }
    user('TAIL_EXACT: keep this live message');
  };
  return {ctx, sessions, commands, meter, engine, session, agent, signal, user, assistant, history,
    llmAccesses: () => llmAccesses, flushes: () => flushes,
    setBusy: value => { busy = value; }, failFlush: () => { failFlush = true; }};
}

test('/compact uses real command routing and durable replacement with zero LLM accesses', async t => {
  const f = fixture(t);
  f.history();
  const beforeSeqs = [...f.session.surface.nodes];
  const originalCount = f.session.seq;
  const before = f.meter.measure(f.session).surfaceTokens;
  const outcome = await f.commands.execute(f.agent, '/compact', [], f.signal);
  assert.equal(outcome.result.kind, 'success');
  assert.match(outcome.result.text, /本地压缩完成/);
  assert.ok(f.meter.measure(f.session).surfaceTokens < before / 2);
  assert.equal(f.session.surface.nodes[0], beforeSeqs[0]);
  assert.ok(f.session.surface.nodes.includes(beforeSeqs.at(-1)));
  assert.ok(f.session.seq > originalCount);
  for (const seq of beforeSeqs) assert.ok(f.session.eventAt(seq), 'original event survives in log');
  const events = f.session.snapshotEvents();
  assert.equal(events.filter(event => event.type === 'compaction/start').length, 1);
  assert.equal(events.filter(event => event.type === 'compaction/end').length, 1);
  const summary = events.find(event => event.type === 'compaction/summary');
  assert.equal(summary.seq, outcome.result.sourceEventSeq);
  assert.equal(summary.data.provider, 'local');
  assert.equal(summary.data.llmStreamCall, undefined);
  assert.equal(events.filter(event => event.type === 'command/run').length, 1);
  assert.equal(events.filter(event => event.type === 'command/done').length, 1);
  assert.equal(f.llmAccesses(), 0);
  assert.equal(f.flushes(), 1);
  assert.doesNotMatch(JSON.stringify(f.session.deriveMessages()), /"text":"\/compact"/);
  console.log(JSON.stringify({check: 'offline_compact', beforeTokens: before, afterTokens: f.meter.measure(f.session).surfaceTokens, originalEvents: originalCount, llmAccesses: f.llmAccesses()}));
});

test('empty history and command arguments do not start compaction', async t => {
  const f = fixture(t);
  assert.equal((await f.commands.execute(f.agent, '/compact', [], f.signal)).result.kind, 'success');
  assert.equal((await f.commands.execute(f.agent, '/compact extra', [], f.signal)).result.kind, 'error');
  assert.equal(f.session.snapshotEvents().filter(event => event.type === 'compaction/start').length, 0);
  assert.equal(f.llmAccesses(), 0);
});

test('busy agent returns immediately without replacing history', async t => {
  const f = fixture(t);
  f.history();
  f.setBusy(true);
  const before = [...f.session.surface.nodes];
  const result = await f.commands.execute(f.agent, '/compact', [], f.signal);
  assert.equal(result.result.kind, 'error');
  assert.match(result.result.text, /仍在运行/);
  assert.deepEqual(f.session.surface.nodes, before);
  assert.equal(f.llmAccesses(), 0);
});

test('the newest call/result pair is retained together', async t => {
  const f = fixture(t);
  f.history();
  const call = f.assistant([{type: 'tool-call', id: 'call-tail', name: 'fixture_tool', arguments: '{}'}]);
  const answer = f.session.append('tool/result', {callId: 'call-tail', message: createToolResultMessage({callId: 'call-tail', content: [{type: 'text', text: 'latest tool result'}], isError: false})}, {surfaceOp: 'append'});
  const result = await f.commands.execute(f.agent, '/compact', [], f.signal);
  assert.equal(result.result.kind, 'success');
  assert.match(result.result.text, /本地压缩完成/);
  assert.ok(f.session.surface.nodes.includes(call.seq));
  assert.ok(f.session.surface.nodes.includes(answer.seq));
  assert.equal(f.llmAccesses(), 0);
});

test('cancelled extraction leaves the surface unchanged and closes its transaction', async t => {
  const f = fixture(t);
  f.history();
  const controller = new AbortController();
  const before = [...f.session.surface.nodes];
  f.engine.summarize = async () => { controller.abort(); controller.signal.throwIfAborted(); };
  const result = await f.engine.executeLocalCommand({agent: f.agent, signal: controller.signal, commandId: 'fixture-cancel', rawInput: ''});
  assert.equal(result.kind, 'error');
  assert.deepEqual(f.session.surface.nodes, before);
  const events = f.session.snapshotEvents();
  assert.equal(events.filter(event => event.type === 'compaction/start').length, 1);
  assert.equal(events.filter(event => event.type === 'compaction/end').length, 1);
  assert.equal(events.filter(event => event.type === 'compaction/summary').length, 0);
  assert.equal(f.flushes(), 1);
});

test('persistence failure is reported after a completed in-memory replacement', async t => {
  const f = fixture(t);
  f.history();
  f.failFlush();
  const result = await f.commands.execute(f.agent, '/compact', [], f.signal);
  assert.equal(result.result.kind, 'error');
  assert.match(result.result.text, /保存失败/);
  assert.equal(f.session.snapshotEvents().filter(event => event.type === 'compaction/summary').length, 1);
  assert.equal(f.llmAccesses(), 0);
});

test('automatic pressure hooks do not access the model', async t => {
  const f = fixture(t);
  assert.equal(await f.engine.compactIfNeeded(f.agent, 'pressure', f.signal), null);
  assert.equal(await f.engine.compactIfNeeded(f.agent, 'context-overflow', f.signal), null);
  assert.equal(await f.engine.compactPressure(f.agent, {}, f.signal), null);
  assert.equal(f.llmAccesses(), 0);
});
