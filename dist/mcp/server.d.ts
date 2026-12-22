import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Backend } from './backend.js';
/** Build the MCP server around a backend. Exported for tests, which use an in-memory transport. */
export declare function createMcpServer(backend: Backend): McpServer;
export interface McpOptions {
    /** Run the browser inside this process instead of sharing the daemon's session. */
    standalone?: boolean;
}
export declare function runMCPServer(options?: McpOptions): Promise<void>;
