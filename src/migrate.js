import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ApiError, collect, nonnegativeCount, pages } from './cloud.js';
import { prepareMemory } from './memory.js';
import { openTranscript, writeJson } from './transcript.js';

export const storageDir = () => resolve(process.env.LETTA_LOCAL_BACKEND_DIR ?? join(homedir(), '.letta', 'lc-local-backend'));
const encoded = (key) => Buffer.from(key).toString('base64url');
const cloudAgentId = /^agent-[a-z0-9_-]+$/i;
const strings = (value) => Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [];
const optionalEndpoint = (error) => error instanceof ApiError && [403, 404, 405, 501].includes(error.status);

export async function migrate({ cloud, key, sourceId, root = storageDir(), signal, report = () => {}, memory = prepareMemory }) {
  if (!cloudAgentId.test(sourceId)) throw new Error('Unexpected Cloud agent ID');
  const base = `/v1/agents/${sourceId}`;
  const localId = `agent-local-${randomUUID()}`;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, '.ldl-'));
  const moves = [];
  const warnings = [];
  try {
    report('Reading agent settings and memory blocks…');
    const { data: agent } = await cloud.get(base, { include: ['agent.tags', 'agent.tools', 'agent.sources'] });
    if (agent?.id !== sourceId) throw new Error('Cloud returned the wrong agent');
    const { data: blocks } = await cloud.get(`${base}/core-memory/blocks`);
    if (!Array.isArray(blocks)) throw new Error('Unexpected memory block response');
    const model = typeof agent.model === 'string' && agent.model.includes('/') && !agent.model.startsWith('letta/') ? agent.model : 'local/default';
    const record = {
      id: localId, name: agent.name ?? 'Letta Cloud agent', description: agent.description ?? null,
      system: agent.system ?? '', tags: strings(agent.tags), model, model_settings: {}, hidden: false,
    };
    await writeJson(join(stage, 'agent.json'), record);

    report('Listing active and archived conversations…');
    const listed = await collect(cloud, '/v1/conversations/', { agent_id: sourceId, archive_status: 'all', order_by: 'created_at', order: 'asc' });
    if (listed.some((row) => row.agent_id && row.agent_id !== sourceId)) throw new Error('Cloud returned conversations for another agent');
    const sessions = [
      { id: 'default', message_ids: agent.message_ids, created_at: agent.created_at },
      ...listed.filter((row) => row.id !== 'default'),
    ];
    const stagedConversations = join(stage, 'conversations');
    await mkdir(stagedConversations, { mode: 0o700 });
    const mapping = [];
    let totalRows = 0;
    let skippedRows = 0;
    for (const [i, listedSession] of sessions.entries()) {
      signal?.throwIfAborted();
      const isDefault = listedSession.id === 'default';
      const source = isDefault ? listedSession : (await cloud.get(`/v1/conversations/${encodeURIComponent(listedSession.id)}`)).data;
      if (source?.id !== listedSession.id || (source.agent_id && source.agent_id !== sourceId)) throw new Error('Cloud returned the wrong conversation');
      const id = isDefault ? 'default' : `local-conv-${randomUUID()}`;
      const folder = encoded(isDefault ? `default:${localId}` : `conversation:${id}`);
      const dir = join(stagedConversations, folder);
      await mkdir(dir, { mode: 0o700 });
      const writer = await openTranscript(dir, {
        id, agent_id: localId, archived: source.archived === true, archived_at: source.archived_at ?? null,
        summary: typeof source.summary === 'string' ? source.summary : null,
      }, source, model);
      const path = `/v1/conversations/${encodeURIComponent(source.id)}/messages`;
      const query = { agent_id: isDefault ? sourceId : undefined };
      let downloaded = 0;
      let count = nonnegativeCount(source.message_count);
      const progress = () => {
        const fraction = count != null && count > 0 ? Math.min(0.99, downloaded / count) : 0;
        const estimate = Math.floor((i + fraction) * 90 / sessions.length);
        report(`~${estimate}% · Conversation ${i + 1}/${sessions.length} · ${downloaded.toLocaleString()}${count == null ? '' : `/${count.toLocaleString()}`} messages`);
      };
      progress();
      for await (const page of pages(cloud, path, { ...query, order: 'asc' })) {
        downloaded += await writer.append(page.rows);
        count ??= page.count;
        progress();
      }
      const stats = await writer.finish();
      mapping.push({ source: source.id, id, ...stats });
      totalRows += stats.messages;
      skippedRows += stats.unprojected;
    }

    report('~90% · Copying memory files…');
    await memory({ dir: join(stage, 'memfs', 'memory'), blocks, remote: record.tags.includes('git-memory-enabled'), sourceId, key, signal });
    const backup = join(stage, 'backup');
    await mkdir(backup, { mode: 0o700 });
    await writeJson(join(backup, 'agent.json'), agent);
    await writeJson(join(backup, 'blocks.json'), blocks);
    report('~94% · Reading legacy archival passages…');
    const archiveFile = join(backup, 'archival-passages.jsonl');
    await writeFile(archiveFile, '', { mode: 0o600 });
    let passages = 0;
    try {
      for await (const { rows } of pages(cloud, `${base}/archival-memory`)) {
        await appendFile(archiveFile, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
        passages += rows.length;
      }
    } catch (error) {
      if (!optionalEndpoint(error)) throw error;
      warnings.push('Legacy archival passages API unavailable.');
    }
    if (passages) warnings.push(`${passages} archival passages saved as JSONL, not indexed locally.`);
    if (skippedRows) warnings.push(`${skippedRows} Cloud message rows retained in raw transcripts only.`);
    await writeJson(join(backup, 'migration.json'), { sourceId, localId, conversations: mapping, passages, warnings });

    signal?.throwIfAborted();
    report('~98% · Installing into the local backend…');
    const install = async (from, directory, name) => {
      const parent = join(root, directory);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const target = join(parent, name);
      await rename(from, target);
      moves.push(target);
    };
    for (const folder of mapping.map(({ id }) => encoded(id === 'default' ? `default:${localId}` : `conversation:${id}`))) {
      await install(join(stagedConversations, folder), 'conversations', folder);
    }
    await install(join(stage, 'memfs'), 'memfs', localId);
    await install(backup, 'ldl-backups', localId);
    await mkdir(join(root, 'agents'), { mode: 0o700, recursive: true });
    // Publish the agent last, with a no-overwrite operation.
    await link(join(stage, 'agent.json'), join(root, 'agents', `${encoded(localId)}.json`));
    return { id: localId, conversations: mapping.length, messages: totalRows, warnings, root };
  } catch (error) {
    for (const path of moves.reverse()) await rm(path, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
