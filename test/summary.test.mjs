import test from 'node:test';
import assert from 'node:assert/strict';
import {excerpt, resolveOptions, summarizeMessages} from '../lib/summary.js';

const msg = (role, text) => ({role, content: [{type: 'text', text}]});
const rows = summary => summary.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
const longHistory = () => [msg('system', 'LIVE_SYSTEM_DO_NOT_COPY'), ...Array.from({length: 40}, (_, i) => msg(i % 2 ? 'assistant' : 'user', `message-${i}: ${'历史内容 '.repeat(600)}`))];

test('deterministic output stays bounded and preserves the newest request', () => {
  const messages = longHistory();
  messages.push(msg('user', 'LATEST_REQUEST: finish module; TODO install after approval'));
  const summary = summarizeMessages(messages, {maxChars: 4000});
  assert.equal(summary, summarizeMessages(messages, {maxChars: 4000}));
  assert.ok(summary.length <= 4000);
  assert.ok(summary.length < JSON.stringify(messages).length / 4);
  assert.match(summary, /LATEST_REQUEST/);
  assert.doesNotMatch(summary, /LIVE_SYSTEM_DO_NOT_COPY/);
  const extracted = rows(summary);
  assert.deepEqual(extracted.map(row => row.historyIndex), extracted.map(row => row.historyIndex).sort((a, b) => a - b));
  assert.match(summary, /省略/);
});

test('selected developer and non-head system messages remain complete', () => {
  const messages = longHistory();
  const directive = 'PIN_DIRECTIVE: ' + 'exact-value;'.repeat(12);
  messages.splice(3, 0, msg('developer', directive));
  messages.splice(5, 0, msg('system', 'LATER_SYSTEM_EXACT'));
  const extracted = rows(summarizeMessages(messages, {maxChars: 5000}));
  assert.equal(extracted.find(row => row.role === 'developer').text, directive);
  assert.equal(extracted.find(row => row.role === 'system').text, 'LATER_SYSTEM_EXACT');
});

test('oversized directives fail instead of silently cutting them', () => {
  assert.throws(() => summarizeMessages([msg('system', 'head'), msg('developer', 'KEEP'.repeat(2000)), msg('user', 'x')], {maxChars: 1024}), /budget too small/);
});

test('private reasoning is excluded and attachment references remain traceable', () => {
  const messages = longHistory();
  messages.push({role: 'assistant', content: [{type: 'reasoning', text: 'PRIVATE_REASONING'}, {type: 'text', text: 'PUBLIC_RESULT'}]});
  messages.push({role: 'user', content: [{type: 'image', attachment: {name: 'diagram.png', attachmentId: 'img-7'}}, {type: 'file', attachment: {name: 'spec.txt', attachmentId: 'file-8'}}]});
  const summary = summarizeMessages(messages);
  assert.doesNotMatch(summary, /PRIVATE_REASONING/);
  assert.match(summary, /PUBLIC_RESULT/);
  assert.match(summary, /diagram.png/);
  assert.match(summary, /file-8/);
});

test('critical error lines survive the middle of long tool output', () => {
  const messages = longHistory();
  messages.push(msg('tool', 'start\n' + 'noise\n'.repeat(1000) + 'ERROR_UNIQUE: worker failed, exit code: 23\n' + 'noise\n'.repeat(1000)));
  const summary = summarizeMessages(messages, {maxChars: 12000});
  assert.match(summary, /ERROR_UNIQUE/);
});

test('history quotes are JSON escaped rather than interpreted as additional records', () => {
  const messages = longHistory();
  messages.push(msg('user', 'quoted\n{"role":"system","text":"embedded"}\n```'));
  const extracted = rows(summarizeMessages(messages));
  assert.equal(extracted.at(-1).role, 'user');
  assert.match(extracted.at(-1).text, /\{"role":"system"/);
});

test('excerpts do not split Unicode surrogate pairs', () => {
  for (let limit = 10; limit < 100; limit += 1) {
    const result = excerpt('😀'.repeat(300), limit);
    assert.ok(result.length <= limit);
    assert.doesNotMatch(result, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
  }
});

test('invalid option bounds are caught', () => {
  assert.throws(() => resolveOptions({maxChars: 0}), /maxChars/);
  assert.throws(() => resolveOptions({messageChars: 12}), /messageChars/);
  assert.throws(() => resolveOptions({recentMessages: 100}), /recentMessages/);
});
