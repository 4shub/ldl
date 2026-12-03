import { execFile } from 'node:child_process';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CLOUD } from './cloud.js';

const exec = promisify(execFile);

function git(cwd, args, signal, extra = []) {
  const configs = [['core.hooksPath', '/dev/null'], ['credential.helper', ''], ['http.followRedirects', 'false'], ...extra];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'LETTA_API_KEY'));
  configs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return exec('git', args, { cwd, signal, timeout: 180_000, maxBuffer: 16 * 1024 * 1024, env: {
    ...env, GIT_CONFIG_COUNT: String(configs.length), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  } });
}

export async function prepareMemory({ dir, blocks, remote, sourceId, key, signal }) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    if (remote) {
      const headers = [['http.extraHeader', `Authorization: Basic ${Buffer.from(`letta:${key}`).toString('base64')}`]];
      if (process.env.LETTA_MEMFS_BACKEND === 'hosted') headers.push(['http.extraHeader', 'x-letta-memfs-backend: hosted']);
      // No checkout until entry types have been validated. Never persist the key or source remote.
      await git(dir, ['clone', '--no-checkout', '--single-branch', '--no-tags', '--template=', `${CLOUD}/v1/git/${sourceId}/state.git`, '.'], signal, headers);
      const { stdout } = await git(dir, ['ls-tree', '-rz', 'HEAD'], signal);
      if (stdout.split('\0').some((entry) => /^(120000|160000) /.test(entry))) {
        throw new Error('Unsupported symlink or submodule in Cloud MemFS');
      }
      await git(dir, ['remote', 'remove', 'origin'], signal);
      await git(dir, ['reset', '--hard', 'HEAD'], signal);
    } else {
      await git(dir, ['init', '--initial-branch=main', '--template='], signal);
      const system = join(dir, 'system');
      await mkdir(system, { mode: 0o700 });
      for (const [index, block] of blocks.entries()) {
        if (typeof block?.value !== 'string' || block.label === 'memory_filesystem') continue;
        const label = typeof block.label === 'string' ? block.label : 'block';
        const name = label.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 60) || 'block';
        const description = typeof block.description === 'string' && block.description.trim() ? block.description : label || 'Imported block';
        await writeFile(join(system, `${String(index + 1).padStart(3, '0')}-${name}.md`),
          `---\ndescription: ${JSON.stringify(description)}\n${block.read_only ? 'read_only: true\n' : ''}---\n${block.value}\n`, { mode: 0o600 });
      }
      await git(dir, ['add', '--', 'system'], signal);
      await git(dir, ['-c', 'user.name=Letta Downloader', '-c', 'user.email=ldl@localhost', 'commit', '--allow-empty', '-m', 'Seed migrated Cloud memory'], signal);
    }
    await chmod(dir, 0o700);
  } catch (error) {
    signal?.throwIfAborted();
    if (error.message === 'Unsupported symlink or submodule in Cloud MemFS') throw error;
    throw new Error(remote ? 'Could not clone Cloud MemFS. Verify Git is installed and the key can read the agent’s MemFS repository.' : 'Could not initialize local MemFS. Verify Git is installed and the destination is writable.');
  }
}
