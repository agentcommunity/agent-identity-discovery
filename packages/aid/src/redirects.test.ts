import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as browser from './browser';
import { performPKAHandshake } from './pka';

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('dns-query', () => ({ query: queryMock }));

import { discover } from './client';

const KEY = 'Eesj9h7MD0cRERrc_ICXu5Lb1WkokpkbWAkRcDsxUvA';
const LEGACY_KEY = `z${'1'.repeat(32)}`;
const RECORD = { v: 'aid1', u: 'https://api.example.com/mcp', p: 'mcp' };
const originalFetch = globalThis.fetch;

type Responder = ReturnType<typeof respondWellKnown>;
type Init = { redirect?: string };

/** Cloudflare Workers accept only `follow` and `manual`, and throw on anything else. */
function workersFetch(respond: Responder) {
  return vi.fn(async (input: unknown, init?: Init) => {
    if (init?.redirect === 'error') {
      throw new TypeError('Invalid redirect value. Use "follow" or "manual".');
    }
    return respond(String(input));
  });
}

const redirect = () =>
  new Response(null, { status: 302, headers: { location: 'https://other.example.net/' } });

/** What browsers return for a redirect under `redirect: 'manual'`. */
const opaqueRedirect = () => Response.error();

function respondWellKnown(wellKnown: () => Response) {
  return (url: string): Response =>
    url.includes('/.well-known/agent') ? wellKnown() : Response.json({ Status: 3 });
}

describe('redirect refusal works on every runtime', () => {
  beforeEach(() => {
    queryMock.mockRejectedValue(Object.assign(new Error('no record'), { code: 'ENOTFOUND' }));
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const clients = [
    ['node', () => discover('example.com')],
    ['browser', () => browser.discover('example.com', { wellKnownFallback: true })],
  ] as const;

  it.each(clients)('%s: reads the well-known fallback on Workers', async (_name, run) => {
    globalThis.fetch = workersFetch(
      respondWellKnown(() => Response.json(RECORD)),
    ) as unknown as typeof fetch;

    const { record } = await run();
    expect(record.uri).toBe(RECORD.u);
  });

  it.each(clients)('%s: refuses a redirected well-known document', async (_name, run) => {
    const fetchMock = workersFetch(respondWellKnown(redirect));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await expect(run()).rejects.toThrow();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes('/.well-known/agent'))).toBe(true);
    expect(urls.some((url) => url.includes('other.example.net'))).toBe(false);
  });

  it.each([
    ['aid2', KEY, undefined, redirect],
    ['aid2', KEY, undefined, opaqueRedirect],
    ['aid1', LEGACY_KEY, 'k1', redirect],
    ['aid1', LEGACY_KEY, 'k1', opaqueRedirect],
  ])('%s: refuses a redirected key proof', async (_version, key, kid, respond) => {
    const fetchMock = workersFetch(respond);

    await expect(
      performPKAHandshake(
        'https://api.example.com/mcp',
        key,
        kid,
        undefined,
        fetchMock as unknown as Parameters<typeof performPKAHandshake>[4],
      ),
    ).rejects.toMatchObject({
      errorCode: 'ERR_SECURITY',
      message: 'PKA redirects are not allowed',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
