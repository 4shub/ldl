import { setTimeout as sleep } from 'node:timers/promises';

export const CLOUD = 'https://api.letta.com';
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

export class ApiError extends Error {
  constructor(path, status) {
    super(`Letta Cloud returned HTTP ${status} for ${path}`);
    this.status = status;
  }
}

export function retryAfterMs(header, now = Date.now()) {
  if (!header) return 0;
  const value = /^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function createCloud({ key, delay = 2500, signal, onWait = () => {}, fetcher = fetch, wait = sleep }) {
  let next = 0;
  let tail = Promise.resolve();
  async function request(path, query) {
    const url = new URL(path, CLOUD);
    if (url.origin !== CLOUD || !url.pathname.startsWith('/v1/')) throw new Error('Invalid Letta Cloud API path');
    for (const [k, v] of Object.entries(query ?? {})) {
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(k, item);
      else if (v != null) url.searchParams.set(k, v);
    }
    for (let attempt = 0; attempt <= 5; attempt++) {
      signal?.throwIfAborted();
      if (next > Date.now()) await wait(next - Date.now(), undefined, { signal });
      let response;
      try {
        response = await fetcher(url, {
          headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
          redirect: 'error',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
        });
        if (response.ok) {
          const data = await response.json();
          next = Date.now() + delay;
          return { data, headers: response.headers };
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof SyntaxError) throw new Error(`Invalid JSON returned for ${path}`);
        if (attempt === 5) throw new Error(`Network request failed for ${path}`);
      }
      if (response) await response.body?.cancel().catch(() => {});
      next = Date.now() + Math.max(delay, retryAfterMs(response?.headers.get('retry-after')));
      if (response && (!RETRYABLE.has(response.status) || attempt === 5)) throw new ApiError(path, response.status);
      const backoff = Math.max(next - Date.now(), 5000 * 2 ** attempt + Math.round(Math.random() * 1000));
      // Fail instead of retrying early when the requested cooldown is unusually long.
      if (backoff > 15 * 60_000) throw new Error('Letta Cloud requested a cooldown longer than 15 minutes. Try again later.');
      next = Date.now() + backoff;
      onWait(`Cloud ${response?.status ?? 'network error'} · retrying in ${Math.ceil(backoff / 1000)}s`);
    }
  }
  return {
    get(path, query) {
      const task = tail.then(() => request(path, query));
      tail = task.catch(() => {});
      return task;
    },
  };
}

export async function* pages(cloud, path, { limit = 50, ...query } = {}) {
  let after;
  const cursors = new Set();
  do {
    const { data, headers } = await cloud.get(path, { limit, ...query, after });
    const rows = Array.isArray(data) ? data : data?.items ?? data?.messages;
    if (!Array.isArray(rows)) throw new Error(`Unexpected list response for ${path}`);
    if (!rows.length) return;
    after = rows.at(-1)?.id;
    if (typeof after !== 'string' || !after || cursors.has(after)) throw new Error(`Pagination did not advance for ${path}`);
    cursors.add(after);
    const count = nonnegativeCount(headers.get('x-total-count') ?? data?.total_count ?? data?.total);
    yield { rows, count };
    // Message APIs can split or filter rows; a short page isn't necessarily EOF.
  } while (after);
}

export function nonnegativeCount(value) {
  if (value == null || (typeof value !== 'number' && !/^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

export async function collect(cloud, path, opts) {
  const data = new Map();
  for await (const { rows } of pages(cloud, path, opts)) {
    for (const row of rows) {
      if (typeof row?.id !== 'string') throw new Error(`Missing row ID for ${path}`);
      data.set(row.id, row);
    }
  }
  return [...data.values()];
}
