// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCPHandler } from '@/lib/protocols/handlers/mcp';

// Workers forbid code generation from the start, and libraries check for it once and remember the
// answer, so it must be refused before they load. `Function.prototype` keeps working.
vi.hoisted(() => {
  const message = 'Code generation from strings disallowed for this context';
  globalThis.Function = new Proxy(Function, {
    apply() {
      throw new EvalError(message);
    },
    construct() {
      throw new EvalError(message);
    },
  });
});

const URI = 'https://mcp.example.com/mcp';

const json = (body: unknown): Response => Response.json(body);

/** A minimal MCP server whose tool declares an output schema, which makes the client compile it. */
const mcpServer = (_url: string | URL, init?: RequestInit): Promise<Response> => {
  if (init?.method !== 'POST') return Promise.resolve(new Response(null, { status: 405 }));
  const message = JSON.parse(init.body as string) as {
    id?: number;
    method: string;
    params?: { protocolVersion?: string };
  };
  if (message.method === 'initialize') {
    return Promise.resolve(
      json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    );
  }
  if (message.method === 'tools/list') {
    return Promise.resolve(
      json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'lookup',
              inputSchema: { type: 'object' },
              outputSchema: {
                type: 'object',
                properties: { value: { type: 'string' } },
                required: ['value'],
              },
            },
          ],
        },
      }),
    );
  }
  return Promise.resolve(new Response(null, { status: 202 }));
};

describe('MCPHandler', () => {
  const fetchMock = vi.fn(mcpServer);

  beforeEach(() => {
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists tools with output schemas where code generation is forbidden, as on Workers', async () => {
    const result = await new MCPHandler().handle({ uri: URI, proto: 'mcp' });

    expect(result.error).toBeUndefined();
    expect(result).toMatchObject({ success: true });
    expect(result.data?.capabilities).toEqual([{ id: 'lookup', type: 'tool' }]);
  });

  it.each([
    ['bearer', { bearer: 'test-value' }, 'authorization', 'Bearer test-value'],
    ['basic', { basic: 'test-value' }, 'authorization', 'Basic test-value'],
    ['API key', { apikey: 'test-value' }, 'x-api-key', 'test-value'],
  ])('sends %s credentials on every request', async (_name, auth, header, value) => {
    const result = await new MCPHandler().handle({ uri: URI, proto: 'mcp', auth });

    expect(result).toMatchObject({ success: true });
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get(header)).toBe(value);
    }
  });

  it.each([401, 403])('asks for credentials when the server answers %i', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('missing required header', { status }));

    const result = await new MCPHandler().handle({ uri: URI, proto: 'mcp' });

    expect(result).toMatchObject({ success: false, needsAuth: true });
  });

  it('does not send credentials to another origin on a redirect', async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 307, headers: { location: 'https://other.example.net/mcp' } }),
    );

    const result = await new MCPHandler().handle({
      uri: URI,
      proto: 'mcp',
      auth: { apikey: 'test-value' },
    });
    fetchMock.mockImplementation(mcpServer);

    expect(result.success).toBe(false);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0);
    for (const [url, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).get('x-api-key')).toBe('test-value');
      expect(init?.redirect).toBe('manual');
      expect(new URL(url).origin).toBe('https://mcp.example.com');
    }
  });
});
