import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApiError, collect, createCloud, retryAfterMs } from '../src/cloud.js';
import { migrate } from '../src/migrate.js';

test('uses Retry-After and paces successive requests', async () => {
  const delays = [];
  const responses = [new Response(null, { status: 429, headers: { 'retry-after': '9' } }), Response.json([]), Response.json([])];
  const messages = [];
  const client = createCloud({ key: 'fake-key', wait: async (ms) => delays.push(ms), onWait: (message) => messages.push(message),
    fetcher: async (url, opts) => {
      assert.equal(url.origin, 'https://api.letta.com');
      assert.equal(opts.headers.authorization, 'Bearer fake-key');
      assert.equal(opts.redirect, 'error');
      return responses.shift();
    } });
  await Promise.all([client.get('/v1/agents/'), client.get('/v1/conversations/')]);
  assert.ok(delays[0] >= 8900);
  assert.ok(delays[1] >= 2400);
  assert.match(messages[0], /429/);
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:05 GMT', 1000), 4000);
});

test('uses cursors through short pages and rejects repeated cursors', async () => {
  const cloud = { get: async (_path, { after }) => ({ data: after === 'a' ? [{ id: 'b' }] : after === 'b' ? [] : [{ id: 'a' }], headers: new Headers() }) };
  assert.deepEqual(await collect(cloud, '/messages'), [{ id: 'a' }, { id: 'b' }]);
  await assert.rejects(collect({ get: async () => ({ data: [{ id: 'a' }], headers: new Headers() }) }, '/messages'), /did not advance/);
});

const sourceId = 'agent-fixture';
const date = '2026-03-01T12:00:00.000Z';
const conversation = { id: 'conv-fixture', agent_id: sourceId, created_at: date, archived: true, summary: 'Old chat',
  in_context_message_ids: ['msg-user', 'msg-assistant', 'msg-return'] };
const rows = [
  { id: 'msg-user', date, message_type: 'user_message', content: 'Hello' },
  { id: 'msg-assistant-0', date, message_type: 'reasoning_message', reasoning: 'Think' },
  { id: 'msg-assistant-1', date, message_type: 'tool_call_message', tool_call: { tool_call_id: 'call-1', name: 'look', arguments: '{"k":1}' } },
  { id: 'msg-return', date, message_type: 'tool_return_message', tool_returns: [{ tool_call_id: 'call-1', status: 'success', tool_return: 'Found' }] },
  { id: 'msg-extension', date, message_type: 'future_message' },
];

function fixture(fail = false) {
  return { get: async (path, query) => {
    let data;
    if (path === `/v1/agents/${sourceId}`) data = { id: sourceId, name: 'Fixture', system: 'Test prompt', model: 'letta/hosted' };
    else if (path.endsWith('/core-memory/blocks')) data = [{ label: 'persona', value: 'Be useful' }];
    else if (path === '/v1/conversations/') data = query.after ? [] : [conversation];
    else if (path === '/v1/conversations/conv-fixture') data = conversation;
    else if (path === '/v1/conversations/default/messages') data = [];
    else if (path === '/v1/conversations/conv-fixture/messages') {
      if (fail) throw new ApiError(path, 403);
      data = query.after === rows[1].id ? rows.slice(2) : query.after ? [] : rows.slice(0, 2);
    } else if (path.endsWith('/archival-memory')) throw new ApiError(path, 404);
    else throw new Error(`Unexpected route: ${path}`);
    return { data, headers: new Headers({ 'x-total-count': '5' }) };
  } };
}

test('migrates archived history, tool calls, core memory, and backups to native paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ldl-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const progress = [];
  const result = await migrate({ cloud: fixture(), key: 'fake-key', sourceId, root, report: (line) => progress.push(line) });
  assert.equal(result.conversations, 2);
  assert.equal(result.messages, 5);
  assert.match(progress.join('\n'), /5\/5 messages/);
  const json = async (...path) => JSON.parse(await readFile(join(root, ...path), 'utf8'));
  const encoded = Buffer.from(result.id).toString('base64url');
  assert.equal((await json('agents', `${encoded}.json`)).model, 'local/default');
  const backup = await json('ldl-backups', result.id, 'migration.json');
  const id = backup.conversations.find((row) => row.source === conversation.id).id;
  const folder = Buffer.from(`conversation:${id}`).toString('base64url');
  const stored = await json('conversations', folder, 'conversation.json');
  assert.equal(stored.archived, true);
  assert.deepEqual(stored.in_context_message_ids, ['msg-user', 'msg-assistant-0', 'msg-return']);
  const entries = (await readFile(join(root, 'conversations', folder, 'messages.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(entries[0].version, 3);
  assert.equal(entries[3].parentId, entries[2].id);
  assert.equal(entries[2].message.content[1].arguments.k, 1);
  assert.match(await readFile(join(root, 'memfs', result.id, 'memory', 'system', '001-persona.md'), 'utf8'), /Be useful/);
  assert.match(await readFile(join(root, 'conversations', folder, 'cloud-messages.jsonl'), 'utf8'), /future_message/);
  if (process.env.LDL_LETTA_CODE_CHECKOUT) {
    execFileSync(process.env.LDL_BUN ?? 'bun', ['-e', `
      import assert from 'node:assert/strict';
      import { LocalStore } from './src/backend/local/local-store.ts';
      const { LDL_AGENT, LDL_CONVERSATION, LDL_ROOT } = process.env;
      const store = new LocalStore(LDL_AGENT, { storageDir: LDL_ROOT, seedDefaultAgent: false, strictAgentAccess: true });
      assert.ok(store.listAgents().items.some(({ id }) => id === LDL_AGENT));
      assert.ok(store.listConversations({ agent_id: LDL_AGENT, archive_status: 'all' }).some(({ id }) => id === LDL_CONVERSATION));
      const history = store.listConversationMessages(LDL_CONVERSATION, { agent_id: LDL_AGENT });
      assert.ok(history.some((row) => row.message_type === 'user_message'));
      assert.ok(history.some((row) => row.message_type === 'tool_return_message'));
    `], { cwd: process.env.LDL_LETTA_CODE_CHECKOUT, env: { ...process.env, LDL_AGENT: result.id, LDL_CONVERSATION: id, LDL_ROOT: root } });
  }
});

test('failed download does not expose a half-written agent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ldl-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(migrate({ cloud: fixture(true), key: 'fake-key', sourceId, root }), /403/);
  assert.deepEqual(await readdir(root), []);
});
