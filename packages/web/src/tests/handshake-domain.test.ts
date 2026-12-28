import { afterEach, describe, expect, it, vi } from 'vitest';
import { processDomain, provideAuth } from '@/hooks/chat-engine/orchestration';
import { LiveDatasource } from '@/lib/datasources/live-datasource';
import type { Datasource } from '@/lib/datasources/types';
import type { DiscoveryResult } from '@/hooks/use-discovery';

type Actions = Parameters<typeof processDomain>[2];
type State = Parameters<typeof provideAuth>[1];

const domain = 'published.example';
const uri = 'https://api.example.net/mcp';

const discovery = {
  ok: true,
  value: {
    record: { v: 'aid2', uri, proto: 'mcp', host: 'api.example.net', port: 443 },
    metadata: {
      dnsQuery: `_agent.${domain}`,
      lookupTime: 1,
      recordType: 'TXT',
      source: 'DNS-over-HTTPS',
      txtRecord: '',
    },
  },
} as unknown as DiscoveryResult;

const id = () => 'id';
const makeActions = (): Actions => new Proxy({}, { get: () => id }) as unknown as Actions;

const makeDatasource = () =>
  ({
    discover: vi.fn<Datasource['discover']>().mockResolvedValue(discovery),
    handshake: vi
      .fn<Datasource['handshake']>()
      .mockResolvedValue({ ok: false, error: new Error('stop here') }),
  }) satisfies Datasource;

describe('the workbench tells the handshake which domain it looked up', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('on the first connection', async () => {
    const datasource = makeDatasource();
    await processDomain(domain, datasource, makeActions());
    expect(datasource.handshake).toHaveBeenCalledWith(uri, expect.objectContaining({ domain }));
  });

  it('on the retry with credentials', async () => {
    const datasource = makeDatasource();
    const state = { status: 'needs_auth', domain, discovery } as unknown as State;
    await provideAuth('token', state, datasource, makeActions());
    expect(datasource.handshake).toHaveBeenCalledWith(uri, expect.objectContaining({ domain }));
  });

  it('in the request body', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ success: false, error: 'stop here' }));
    await new LiveDatasource().handshake(uri, { proto: 'mcp', domain });
    const body = JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string) as unknown;
    expect(body).toEqual({ uri, proto: 'mcp', domain });
  });
});
