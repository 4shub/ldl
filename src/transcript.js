import { randomUUID } from 'node:crypto';
import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const writeJson = (file, data) => writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
const lines = (rows) => rows.map((row) => `${JSON.stringify(row)}\n`).join('');
const text = (value) => ({ type: 'text', text: value });
const date = (value, fallback) => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : fallback;
const strings = (value) => Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];

function contentParts(content, images = false) {
  if (typeof content === 'string') return [text(content)];
  return Array.isArray(content) ? content.flatMap((part) => {
    if (part?.type === 'text' && typeof part.text === 'string') return [text(part.text)];
    if (images && part?.type === 'image' && part.source?.type === 'base64' &&
        typeof part.source.data === 'string' && typeof part.source.media_type === 'string') {
      return [{ type: 'image', data: part.source.data, mimeType: part.source.media_type }];
    }
    return [];
  }) : [];
}

function argumentsObject(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* Original is retained in cloud-messages.jsonl. */ }
  return {};
}

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export async function openTranscript(dir, conversation, source, model) {
  const path = join(dir, 'messages.jsonl');
  const raw = join(dir, 'cloud-messages.jsonl');
  const created = date(source.created_at, new Date().toISOString());
  const active = new Set(strings(source.in_context_message_ids ?? source.message_ids));
  const calls = new Map();
  const seen = new Set();
  let parentId = null;
  let assistant;
  let mostRecent = null;
  let unprojected = 0;
  const add = (entries, row, fields, suffix = '') => {
    const timestamp = date(row.date, created);
    const id = `${row.id}${suffix}`;
    const entryId = randomUUID().replaceAll('-', '').slice(0, 16);
    entries.push({ type: 'message', id: entryId, parentId, timestamp, message: {
      id, timestamp: Date.parse(timestamp), metadata: { created_at: timestamp,
        agent_id: conversation.agent_id, conversation_id: conversation.id }, ...fields,
    } });
    parentId = entryId;
    return id;
  };
  const activeIds = [];
  const isActive = (row) => active.has(row.id) || active.has(row.id.replace(/-\d+$/, ''));
  const flush = (entries) => {
    if (!assistant) return;
    const id = add(entries, assistant.row, {
      role: 'assistant', content: assistant.parts, provider: 'ldl-history', model,
      api: 'openai-completions', usage, stopReason: assistant.toolCall ? 'toolUse' : 'stop',
    });
    for (const part of assistant.parts) if (part.type === 'toolCall') calls.set(part.id, { name: part.name, active: assistant.active });
    if (assistant.active) activeIds.push(id);
    assistant = undefined;
  };
  await writeFile(path, lines([{ type: 'session', version: 3, id: conversation.id, timestamp: created, cwd: process.cwd() }]), { mode: 0o600 });
  await writeFile(raw, '', { mode: 0o600 });
  return {
    async append(rows) {
      const entries = [];
      const originals = [];
      for (const row of rows) {
        if (typeof row?.id !== 'string') throw new Error('Cloud message had no ID');
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        originals.push(row);
        mostRecent = date(row.date, mostRecent);
        if (['assistant_message', 'reasoning_message', 'tool_call_message'].includes(row.message_type)) {
          const toolCalls = Array.isArray(row.tool_calls) && row.tool_calls.length ? row.tool_calls : [row.tool_call];
          const parts = row.message_type === 'assistant_message' ? contentParts(row.content) :
            row.message_type === 'reasoning_message' ? (typeof row.reasoning === 'string' ? [{ type: 'thinking', thinking: row.reasoning }] : []) :
              toolCalls.filter((call) => call && typeof call.tool_call_id === 'string' && typeof call.name === 'string').map((call) => ({
                type: 'toolCall', id: call.tool_call_id, name: call.name, arguments: argumentsObject(call.arguments),
              }));
          if (!parts.length) { unprojected++; continue; }
          if (assistant && assistant.row.step_id && row.step_id && assistant.row.step_id !== row.step_id) flush(entries);
          assistant ??= { row, parts: [], active: false, toolCall: false };
          assistant.parts.push(...parts);
          assistant.active ||= isActive(row);
          assistant.toolCall ||= row.message_type === 'tool_call_message';
          continue;
        }
        flush(entries);
        if (row.message_type === 'user_message') {
          const content = contentParts(row.content, true);
          if (content.length) {
            const id = add(entries, row, { role: 'user', content, ...(row.otid ? { otid: row.otid } : {}) });
            if (isActive(row)) activeIds.push(id);
          } else unprojected++;
        } else if (row.message_type === 'tool_return_message') {
          const returns = Array.isArray(row.tool_returns) && row.tool_returns.length ? row.tool_returns : [row];
          for (const [index, result] of returns.entries()) {
            const call = calls.get(result?.tool_call_id);
            if (!call) { unprojected++; continue; }
            const id = add(entries, row, { role: 'toolResult', toolCallId: result.tool_call_id, toolName: call.name,
              content: contentParts(result.tool_return, true), isError: result.status === 'error' }, index ? `:result:${index}` : '');
            if (isActive(row) && call.active) activeIds.push(id);
          }
        } else unprojected++;
      }
      if (originals.length) await appendFile(raw, lines(originals));
      if (entries.length) await appendFile(path, lines(entries));
      return originals.length;
    },
    async finish() {
      const entries = [];
      flush(entries);
      if (entries.length) await appendFile(path, lines(entries));
      await writeJson(join(dir, 'manifest.json'), {
        schema_version: 2, message_format: 'pi-session-entry-jsonl', provider_stack: 'pi-ai', created_at: created,
      });
      await writeJson(join(dir, 'conversation.json'), {
        ...conversation, created_at: created, updated_at: date(source.updated_at, mostRecent ?? created),
        last_message_at: date(source.last_message_at, mostRecent), in_context_message_ids: activeIds,
      });
      return { unprojected, messages: seen.size };
    },
  };
}
