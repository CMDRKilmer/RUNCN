import { mcpBridge } from '@src/infrastructure/mcp/bridge';
import { createBaseTools } from './base-tools';
import { createFleetQueryTools } from './fleet-query-tools';
import { createFleetActionTools } from './fleet-action-tools';
import { createContractTools } from './contract-tools';
import { createContractDraftTools } from './contract-draft-tools';

function init() {
  mcpBridge.registerTools([
    ...createBaseTools(),
    ...createFleetQueryTools(),
    ...createFleetActionTools(),
    ...createContractTools(),
    ...createContractDraftTools(),
  ]);
  mcpBridge.start();
}

// 唯一开关在 XIT SET → MCP，功能列表里不再重复出现。
features.add(import.meta.url, init, 'MCP 本地桥接服务（供外部 AI Agent 连接）。', true);
