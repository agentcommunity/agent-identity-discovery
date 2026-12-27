import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { WebSocketClientTransport } from '@modelcontextprotocol/sdk/client/websocket.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { ProtocolHandler, ProtocolHandlerOptions, ProtocolResult } from '../types';

/**
 * MCP protocol handler - performs MCP SDK handshake
 */
export class MCPHandler implements ProtocolHandler {
  readonly token = 'mcp' as const;
  readonly canConnect = true;

  async handle(options: ProtocolHandlerOptions): Promise<ProtocolResult> {
    const { uri, auth } = options;

    try {
      const url = new URL(uri);
      const transport = this.createTransport(url, auth);
      const client = new Client(
        { name: 'aid-discovery-web', version: '1.0.0' },
        // The SDK's default validator (Ajv) generates code at runtime, which Cloudflare Workers forbid.
        { jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
      );

      await client.connect(transport);
      const toolsResult = await client.listTools();
      await client.close();

      // Map tools to our expected capability structure
      const capabilities = (toolsResult.tools ?? []).map((tool) => ({
        id: tool.name,
        type: 'tool' as const,
      }));

      return {
        success: true,
        proto: this.token,
        data: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'Connected Server', version: '1.0.0' },
          capabilities,
        },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      // Servers word their refusals freely, so trust the HTTP status before the message.
      const status = error instanceof StreamableHTTPError ? error.code : undefined;
      const needsAuth = status === 401 || status === 403 || /401|403|unauthori[sz]ed/i.test(msg);

      if (needsAuth) {
        return {
          success: false,
          proto: this.token,
          needsAuth: true,
          compliantAuth: false, // Will be set by route handler if compliant
          error: msg,
        };
      }

      return {
        success: false,
        proto: this.token,
        error: msg,
      };
    }
  }

  private createTransport(url: URL, auth?: ProtocolHandlerOptions['auth']): Transport {
    // A WebSocket client cannot set request headers, so credentials only apply to HTTP.
    if (url.protocol.startsWith('ws')) return new WebSocketClientTransport(url);

    const headers: Record<string, string> = {};
    if (auth?.bearer) headers.Authorization = 'Bearer ' + auth.bearer;
    if (auth?.basic) headers.Authorization = 'Basic ' + auth.basic;
    if (auth?.apikey) headers['x-api-key'] = auth.apikey;

    // The SDK follows redirects only within the same origin, so credentials stay with this server.
    return new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  }
}
