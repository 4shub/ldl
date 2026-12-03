#!/usr/bin/env node
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { resolve } from 'node:path';
import { autocomplete, cancel, confirm, intro, isCancel, log, outro, password, spinner } from '@clack/prompts';
import { collect, createCloud } from './cloud.js';
import { migrate, storageDir } from './migrate.js';

const help = `ldl — Letta Downloader

Usage: ldl [--storage-dir <path>] [--delay-ms <milliseconds>]

  --storage-dir  Letta Code local storage (default: $LETTA_LOCAL_BACKEND_DIR
                 or ~/.letta/lc-local-backend)
  --delay-ms    Time between Cloud API requests (default and minimum: 2500)
  -h, --help    Show help
`;
const printable = (text) => stripVTControlCharacters(String(text)).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 120);
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

async function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean', short: 'h' }, 'storage-dir': { type: 'string' }, 'delay-ms': { type: 'string' },
  } });
  if (values.help) { process.stdout.write(help); return; }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Run ldl from an interactive terminal.');
  const delay = Number(values['delay-ms'] ?? 2500);
  if (!Number.isInteger(delay) || delay < 2500 || delay > 300_000) throw new Error('--delay-ms must be between 2500 and 300000.');
  if (values['storage-dir'] === '') throw new Error('--storage-dir cannot be empty.');
  const root = values['storage-dir'] ? resolve(values['storage-dir']) : storageDir();
  intro('ldl · Letta Downloader');
  const secret = await password({ message: 'Letta Cloud API key', validate: (value) => !value?.trim() ? 'Enter a key to continue' : undefined });
  if (isCancel(secret)) { cancel('Cancelled.'); return; }
  const key = secret.trim();
  const controller = new AbortController();
  const activity = spinner({ onCancel: () => controller.abort() });
  let spinning = false;
  const start = (message) => { activity.start(message); spinning = true; };
  const stop = (message) => { if (spinning) activity.stop(message); spinning = false; };
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    start('Listing your Cloud agents…');
    const cloud = createCloud({ key, delay, signal: controller.signal, onWait: (message) => activity.message(message) });
    const agents = await collect(cloud, '/v1/agents/', { limit: 100 });
    stop(`${agents.length} Cloud agents found`);
    if (!agents.length) { outro('Nothing to download.'); return; }
    const id = await autocomplete({
      message: 'Pick an agent', maxItems: 10, placeholder: 'Type a name to filter',
      options: agents.map((agent) => ({ value: agent.id, label: printable(agent.name || agent.id), hint: printable(agent.id) })),
    });
    if (isCancel(id)) { cancel('Cancelled.'); return; }
    const confirmed = await confirm({ message: `Create a new local copy in ${printable(root)}?`, initialValue: true });
    if (isCancel(confirmed) || !confirmed) { cancel('Cancelled.'); return; }
    start('Starting download…');
    const result = await migrate({ cloud, key, sourceId: id, root, signal: controller.signal, report: (message) => activity.message(message) });
    stop(`100% · ${result.conversations} conversations · ${result.messages.toLocaleString()} message rows downloaded`);
    for (const warning of result.warnings) log.warn(warning);
    log.info(`Open in Letta Code:\nLETTA_LOCAL_BACKEND_EXPERIMENTAL=1 LETTA_LOCAL_BACKEND_DIR=${quote(root)} letta --agent ${result.id}`);
    outro(`Local agent: ${result.id}`);
  } catch (error) {
    stop(controller.signal.aborted ? 'Cancelled' : 'Download failed');
    if (controller.signal.aborted) { process.exitCode = 130; return; }
    throw error;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

main().catch((error) => {
  log.error(error?.status === 401 ? 'Letta Cloud rejected the API key.' : printable(error.message));
  process.exitCode = 1;
});
