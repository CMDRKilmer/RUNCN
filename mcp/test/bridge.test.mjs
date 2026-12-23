import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import WebSocket, { WebSocketServer } from 'ws';
import {
  ALLOWED_ORIGIN,
  CLOSE_CODE_UNAUTHORIZED,
  CLOSE_CODE_UNSUPPORTED_PROTOCOL,
  PROTOCOL_VERSION,
  SERVER_VERSION,
} from '../dist/protocol.js';
import { createPrunMcpServer } from '../dist/tools.js';
import {
  computeMcpAuthProof,
  computeRpcTimeoutMs,
  timingSafeTokenEqual,
  WsBridge,
} from '../dist/ws-bridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_INDEX_PATH = path.resolve(__dirname, '..', 'dist', 'index.js');

const EXPECTED_TOOLS = [
  'prun_status',
  'prun_get_bases',
  'prun_fleet_get_state',
  'prun_fleet_plan_chain',
  'prun_fleet_plan_loop',
  'prun_fleet_create_route',
  'prun_fleet_manage_route',
  'prun_fleet_purchase',
  'prun_fleet_update_config',
  'prun_contracts_list',
  'prun_contracts_get',
  'prun_contracts_pending_actions',
  'prun_contracts_list_drafts',
  'prun_contracts_draft',
  'prun_contracts_prepare_depart',
  'prun_contracts_fulfill',
];

const messageQueues = new WeakMap();

function attachMessageQueue(ws) {
  const queue = [];
  messageQueues.set(ws, queue);
  ws.on('message', data => {
    queue.push(JSON.parse(data.toString('utf8')));
  });
}

function nextJsonMessage(ws) {
  const queue = messageQueues.get(ws);
  if (queue !== undefined && queue.length > 0) {
    return Promise.resolve(queue.shift());
  }
  return new Promise((resolve, reject) => {
    const onMessage = () => {
      ws.off('error', onError);
      ws.off('close', onClose);
      if (queue !== undefined && queue.length > 0) {
        resolve(queue.shift());
      }
    };
    const onError = err => {
      ws.off('message', onMessage);
      ws.off('close', onClose);
      reject(err);
    };
    const onClose = (code, reason) => {
      ws.off('message', onMessage);
      ws.off('error', onError);
      reject(new Error(`Socket closed (${code}: ${reason.toString('utf8')})`));
    };
    ws.once('message', onMessage);
    ws.once('error', onError);
    ws.once('close', onClose);
  });
}

function waitForClose(ws) {
  return new Promise(resolve => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve({ code: 1006, reason: '' });
      return;
    }
    ws.once('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
}

function connectWs(url, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, headers !== undefined ? { headers } : undefined);
    attachMessageQueue(ws);
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => {
      const err = new Error(`Unexpected HTTP status: ${res.statusCode}`);
      err.statusCode = res.statusCode;
      reject(err);
    });
    ws.once('error', err => reject(err));
  });
}

async function connectAndAuthenticate(port, token, overrides = {}) {
  const ws = await connectWs(`ws://127.0.0.1:${port}`, {
    Origin: ALLOWED_ORIGIN,
  });
  const challenge = await nextJsonMessage(ws);
  assert.equal(challenge.type, 'challenge');
  const serverNonce = challenge.serverNonce;
  const role = overrides.role ?? 'extension';
  const clientNonce = crypto.randomBytes(32).toString('hex');
  const clientProof = computeMcpAuthProof(token, 'client', role, serverNonce, clientNonce);
  const ackPromise = nextJsonMessage(ws);
  ws.send(
    JSON.stringify({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      role,
      clientNonce,
      clientProof,
      extensionVersion: '26.12.1',
      companyCode: 'TEST',
      companyName: 'Test Corp',
      allowWrite: false,
      ...overrides,
    }),
  );
  const ack = await ackPromise;
  return { ws, ack, serverNonce, clientNonce };
}

test('helper utilities: timingSafeTokenEqual and computeRpcTimeoutMs', () => {
  assert.equal(timingSafeTokenEqual('secret-token', 'secret-token'), true);
  assert.equal(timingSafeTokenEqual('secret-token', 'secret-tokeN'), false);
  assert.equal(timingSafeTokenEqual('short', 'much-longer-token'), false);
  assert.equal(timingSafeTokenEqual('', ''), false);
  assert.equal(timingSafeTokenEqual('abc', ''), false);

  assert.equal(computeRpcTimeoutMs(undefined), 30_000);
  assert.equal(computeRpcTimeoutMs({ timeoutMs: 10_000 }), 30_000);
  assert.equal(computeRpcTimeoutMs({ timeoutMs: 40_000 }), 45_000);
});

test('Origin validation rejects missing and disallowed origins with HTTP 403', async () => {
  const logs = [];
  const bridge = new WsBridge({
    port: 0,
    token: 'test-secret-token',
    allowAnyOrigin: false,
    log: msg => logs.push(msg),
  });
  await bridge.start();

  try {
    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${bridge.getPort()}`, { Origin: 'https://evil.example' }),
      err => err.statusCode === 403,
    );

    await assert.rejects(
      () => connectWs(`ws://127.0.0.1:${bridge.getPort()}`),
      err => err.statusCode === 403,
    );
  } finally {
    await bridge.close();
  }
});

test('Missing server token logs setup hint and closes connections with 4001', async () => {
  const logs = [];
  const bridge = new WsBridge({
    port: 0,
    token: '',
    allowAnyOrigin: true,
    log: msg => logs.push(msg),
  });
  await bridge.start();

  try {
    assert.equal(
      logs.some(line => line.includes('RPRUN_MCP_TOKEN')),
      true,
    );

    const ws = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`);
    const closed = await waitForClose(ws);
    assert.equal(closed.code, CLOSE_CODE_UNAUTHORIZED);
  } finally {
    await bridge.close();
  }
});

test('Invalid client token (same length and different length) closes with 4001', async () => {
  const bridge = new WsBridge({
    port: 0,
    token: 'abcdef0123456789',
    allowAnyOrigin: false,
    log: () => {},
  });
  await bridge.start();

  try {
    // Same byte length, wrong proof.
    const ws1 = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`, {
      Origin: ALLOWED_ORIGIN,
    });
    const challenge1 = await nextJsonMessage(ws1);
    const close1 = waitForClose(ws1);
    const nonce1 = crypto.randomBytes(32).toString('hex');
    ws1.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        role: 'extension',
        clientNonce: nonce1,
        clientProof: computeMcpAuthProof(
          'abcdef0123456780',
          'client',
          'extension',
          challenge1.serverNonce,
          nonce1,
        ),
        extensionVersion: '1.0.0',
        allowWrite: false,
      }),
    );
    assert.equal((await close1).code, CLOSE_CODE_UNAUTHORIZED);

    // Cross-role replay: proof signed for 'extension' replayed as 'client' must fail.
    const ws2 = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`, {
      Origin: ALLOWED_ORIGIN,
    });
    const challenge2 = await nextJsonMessage(ws2);
    const close2 = waitForClose(ws2);
    const nonce2 = crypto.randomBytes(32).toString('hex');
    ws2.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        role: 'client',
        clientNonce: nonce2,
        clientProof: computeMcpAuthProof(
          'abcdef0123456789',
          'client',
          'extension',
          challenge2.serverNonce,
          nonce2,
        ),
        extensionVersion: '1.0.0',
        allowWrite: false,
      }),
    );
    assert.equal((await close2).code, CLOSE_CODE_UNAUTHORIZED);

    // Cross-session replay: proof signed against a previous serverNonce must fail.
    const ws3 = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`, {
      Origin: ALLOWED_ORIGIN,
    });
    await nextJsonMessage(ws3);
    const close3 = waitForClose(ws3);
    ws3.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        role: 'extension',
        clientNonce: nonce2,
        clientProof: computeMcpAuthProof(
          'abcdef0123456789',
          'client',
          'extension',
          challenge2.serverNonce,
          nonce2,
        ),
        extensionVersion: '1.0.0',
        allowWrite: false,
      }),
    );
    assert.equal((await close3).code, CLOSE_CODE_UNAUTHORIZED);
  } finally {
    await bridge.close();
  }
});

test('Rejects extension with unsupported protocol version (4002)', async () => {
  const bridge = new WsBridge({
    port: 0,
    token: 'abcdef0123456789',
    allowAnyOrigin: false,
    log: () => {},
  });
  await bridge.start();

  try {
    const ws = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`, {
      Origin: ALLOWED_ORIGIN,
    });
    const challenge = await nextJsonMessage(ws);
    assert.equal(challenge.type, 'challenge');
    assert.equal(challenge.protocolVersion, PROTOCOL_VERSION);
    const close = waitForClose(ws);
    const clientNonce = crypto.randomBytes(32).toString('hex');
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION - 1,
        role: 'extension',
        clientNonce,
        clientProof: computeMcpAuthProof(
          'abcdef0123456789',
          'client',
          'extension',
          challenge.serverNonce,
          clientNonce,
        ),
        extensionVersion: '1.0.0',
        allowWrite: false,
      }),
    );
    assert.equal((await close).code, CLOSE_CODE_UNSUPPORTED_PROTOCOL);
  } finally {
    await bridge.close();
  }
});

test('Full MCP + WS bridge E2E: handshake, 9 tools, prun_status, RPC roundtrip, WRITE_DISABLED, multi-tab', async () => {
  const token = '0123456789abcdef0123456789abcdef';
  const bridge = new WsBridge({
    port: 0,
    token,
    allowAnyOrigin: false,
    log: () => {},
  });
  await bridge.start();

  const mcpServer = createPrunMcpServer(bridge);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  let extWs1;
  let extWs2;

  try {
    // 1. Verify all 16 base + FLEET + contract tools are registered with exact names.
    const listResult = await client.listTools();
    assert.equal(listResult.tools.length, EXPECTED_TOOLS.length);
    const actualNames = listResult.tools.map(t => t.name);
    assert.deepEqual(actualNames, EXPECTED_TOOLS);

    const toolsByName = new Map(listResult.tools.map(t => [t.name, t]));
    for (const param of [
      'includeBuildings',
      'includeReclaimable',
      'detailedBuildings',
      'aggregateOrders',
      'includeBurnMaterials',
      'includeStorageDetails',
      'includeWorkforceDetails',
    ]) {
      assert.equal(
        param in toolsByName.get('prun_get_bases').inputSchema.properties,
        true,
        `prun_get_bases should expose ${param}`,
      );
    }
    for (const param of [
      'includeDefinitions',
      'includeFleetTiles',
      'includeRegistered',
      'includeEncodedWaypoints',
      'includeShipDetails',
    ]) {
      assert.equal(
        param in toolsByName.get('prun_fleet_get_state').inputSchema.properties,
        true,
        `prun_fleet_get_state should expose ${param}`,
      );
    }
    assert.equal(
      toolsByName.get('prun_fleet_get_state').description.includes('one entry per route and ship'),
      true,
    );

    // 2. Verify prun_status works while disconnected (non-error response) and serializes compact JSON.
    const disconnectedRes = await client.callTool({ name: 'prun_status', arguments: {} });
    assert.equal(disconnectedRes.isError ?? false, false);
    assert.equal(disconnectedRes.content[0].text.includes('\n'), false);
    const disconnectedPayload = JSON.parse(disconnectedRes.content[0].text);
    assert.equal(disconnectedPayload.connected, false);
    assert.equal(disconnectedPayload.port, bridge.getPort());
    assert.equal(typeof disconnectedPayload.hint, 'string');
    assert.equal(disconnectedPayload.hint.length > 0, true);

    // 3. Valid extension handshake + ping/pong + state_update.
    const conn1 = await connectAndAuthenticate(bridge.getPort(), token, {
      companyCode: 'ACME',
      companyName: 'Acme Logistics',
      allowWrite: false,
    });
    extWs1 = conn1.ws;
    assert.deepEqual(conn1.ack, {
      type: 'hello_ack',
      ok: true,
      serverVersion: SERVER_VERSION,
      serverProof: computeMcpAuthProof(
        token,
        'server',
        'extension',
        conn1.serverNonce,
        conn1.clientNonce,
      ),
    });

    const pongPromise = nextJsonMessage(extWs1);
    extWs1.send(JSON.stringify({ type: 'ping' }));
    assert.deepEqual(await pongPromise, { type: 'pong' });

    extWs1.send(
      JSON.stringify({
        type: 'state_update',
        companyCode: 'ACME',
        companyName: 'Acme Corp Updated',
        allowWrite: false,
      }),
    );

    // Wire up mock extension RPC handler on extWs1.
    extWs1.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type !== 'request') {
        return;
      }

      if (msg.method === 'prun_status') {
        extWs1.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              extensionVersion: '26.12.1',
              allowWrite: false,
              company: { code: 'ACME', name: 'Acme Corp Updated' },
              toolCount: 9,
            },
          }),
        );
        return;
      }

      if (msg.method === 'prun_get_bases') {
        extWs1.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              tab: 1,
              filter: msg.params,
              bases: [{ siteId: 'site-1', planetNaturalId: 'OT-580b', planetName: 'Montem' }],
            },
          }),
        );
        return;
      }

      if (msg.method === 'prun_fleet_create_route') {
        extWs1.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: false,
            error: {
              code: 'WRITE_DISABLED',
              message: 'MCP write operations are disabled in XIT SET -> MCP.',
            },
          }),
        );
        return;
      }

      if (msg.method === 'prun_fleet_purchase' && msg.params?.mode === 'execute') {
        extWs1.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: false,
            error: {
              code: 'WRITE_DISABLED',
              message: 'MCP write operations are disabled in XIT SET -> MCP.',
            },
          }),
        );
      }
    });

    // 4. prun_status when connected returns merged extension + bridge state.
    const connectedRes = await client.callTool({ name: 'prun_status', arguments: {} });
    assert.equal(connectedRes.isError ?? false, false);
    const connectedPayload = JSON.parse(connectedRes.content[0].text);
    assert.equal(connectedPayload.connected, true);
    assert.equal(connectedPayload.port, bridge.getPort());
    assert.equal(connectedPayload.serverVersion, SERVER_VERSION);
    assert.equal(connectedPayload.company.code, 'ACME');
    assert.equal(connectedPayload.toolCount, 9);

    // 5. RPC roundtrip with parameters.
    const basesRes = await client.callTool({
      name: 'prun_get_bases',
      arguments: { planet: 'Montem', includeBurn: true, includeStorage: true },
    });
    assert.equal(basesRes.isError ?? false, false);
    assert.equal(basesRes.content[0].text.includes('\n'), false);
    const basesPayload = JSON.parse(basesRes.content[0].text);
    assert.equal(basesPayload.tab, 1);
    assert.deepEqual(basesPayload.filter, {
      planet: 'Montem',
      includeBurn: true,
      includeStorage: true,
    });
    assert.equal(basesPayload.bases[0].planetName, 'Montem');

    // 6. Error propagation (WRITE_DISABLED) on write tools.
    const writeErrRes = await client.callTool({
      name: 'prun_fleet_create_route',
      arguments: { ship: 'SHIP-01', origin: 'BEN', planets: ['OT-580b'], loop: true },
    });
    assert.equal(writeErrRes.isError, true);
    const writeErrPayload = JSON.parse(writeErrRes.content[0].text);
    assert.equal(writeErrPayload.error.code, 'WRITE_DISABLED');

    const purchaseExecErrRes = await client.callTool({
      name: 'prun_fleet_purchase',
      arguments: { mode: 'execute', routeId: 'route-1', rounds: 2 },
    });
    assert.equal(purchaseExecErrRes.isError, true);
    const purchaseExecErrPayload = JSON.parse(purchaseExecErrRes.content[0].text);
    assert.equal(purchaseExecErrPayload.error.code, 'WRITE_DISABLED');

    // 7. Multi-tab: newest authenticated tab receives requests; disconnecting mid-flight fails cleanly and falls back to tab 1.
    const conn2 = await connectAndAuthenticate(bridge.getPort(), token, {
      companyCode: 'ACME',
      allowWrite: false,
    });
    extWs2 = conn2.ws;
    assert.equal(conn2.ack.ok, true);

    extWs2.once('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'request') {
        // Simulate abrupt tab close before replying.
        extWs2.terminate();
      }
    });

    const disconnectedRpcRes = await client.callTool({
      name: 'prun_get_bases',
      arguments: { planet: 'Promitor' },
    });
    assert.equal(disconnectedRpcRes.isError, true);
    const disconnectedRpcPayload = JSON.parse(disconnectedRpcRes.content[0].text);
    assert.equal(disconnectedRpcPayload.error.code, 'DISCONNECTED');

    // Subsequent call falls back to tab 1 seamlessly.
    const fallbackRes = await client.callTool({
      name: 'prun_get_bases',
      arguments: { planet: 'Montem' },
    });
    assert.equal(fallbackRes.isError ?? false, false);
    const fallbackPayload = JSON.parse(fallbackRes.content[0].text);
    assert.equal(fallbackPayload.tab, 1);
    assert.deepEqual(fallbackPayload.filter, { planet: 'Montem' });
  } finally {
    if (extWs1 !== undefined) {
      extWs1.terminate();
    }
    if (extWs2 !== undefined) {
      extWs2.terminate();
    }
    await client.close();
    await mcpServer.close();
    await bridge.close();
  }
});

test('RPC timeout rejects with TIMEOUT and allowAnyOrigin allows non-APEX origins for tests', async () => {
  const token = 'timeout-test-token';
  const bridge = new WsBridge({
    port: 0,
    token,
    allowAnyOrigin: true,
    defaultTimeoutMs: 120,
    log: () => {},
  });
  await bridge.start();

  let ws;
  try {
    ws = await connectWs(`ws://127.0.0.1:${bridge.getPort()}`, { Origin: 'https://test.local' });
    const challenge = await nextJsonMessage(ws);
    assert.equal(challenge.type, 'challenge');
    const clientNonce = crypto.randomBytes(32).toString('hex');
    const ackPromise = nextJsonMessage(ws);
    ws.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        role: 'extension',
        clientNonce,
        clientProof: computeMcpAuthProof(
          token,
          'client',
          'extension',
          challenge.serverNonce,
          clientNonce,
        ),
        extensionVersion: '1.0.0',
        allowWrite: false,
      }),
    );
    const ack = await ackPromise;
    assert.equal(ack.ok, true);
    assert.equal(
      ack.serverProof,
      computeMcpAuthProof(token, 'server', 'extension', challenge.serverNonce, clientNonce),
    );

    await assert.rejects(
      () => bridge.call('prun_get_bases', {}),
      err => err.code === 'TIMEOUT',
    );
  } finally {
    if (ws !== undefined) {
      ws.terminate();
    }
    await bridge.close();
  }
});

test('CLI entrypoint dist/index.js works over stdio transport', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_INDEX_PATH],
    env: {
      ...process.env,
      RPRUN_MCP_PORT: '0',
      RPRUN_MCP_TOKEN: 'stdio-smoke-token',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-test-client', version: '1.0.0' });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, EXPECTED_TOOLS.length);
    assert.deepEqual(
      listed.tools.map(t => t.name),
      EXPECTED_TOOLS,
    );

    const statusRes = await client.callTool({ name: 'prun_status', arguments: {} });
    assert.equal(statusRes.isError ?? false, false);
    const statusPayload = JSON.parse(statusRes.content[0].text);
    assert.equal(statusPayload.connected, false);
    assert.equal(statusPayload.tokenConfigured, true);
  } finally {
    await client.close();
  }
});

test('Second instance attaches to a running bridge and relays RPC through it', async () => {
  const token = 'multi-instance-test-token';
  const hostBridge = new WsBridge({
    port: 0,
    token,
    allowAnyOrigin: false,
    log: () => {},
  });
  await hostBridge.start();
  const sharedPort = hostBridge.getPort();

  const clientBridge = new WsBridge({
    port: sharedPort,
    token,
    allowAnyOrigin: false,
    log: () => {},
  });

  let extWs;
  try {
    // The second instance must not die with EADDRINUSE; it attaches as a client.
    await clientBridge.start();

    const clientState = clientBridge.getConnectionState();
    assert.equal(clientState.mode, 'client');
    assert.equal(clientState.connected, true);
    assert.equal(clientState.port, sharedPort);

    // The extension talks to the host instance only.
    const conn = await connectAndAuthenticate(sharedPort, token, {
      companyCode: 'ACME',
      allowWrite: false,
    });
    extWs = conn.ws;
    assert.equal(conn.ack.ok, true);

    extWs.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type !== 'request') {
        return;
      }
      extWs.send(
        JSON.stringify({
          type: 'response',
          id: msg.id,
          ok: true,
          result: { relayed: true, method: msg.method, params: msg.params ?? null },
        }),
      );
    });

    // Calls issued by the client instance are relayed by the host to the extension.
    const result = await clientBridge.call('prun_fleet_get_state', { refreshRoutes: false });
    assert.equal(result.relayed, true);
    assert.equal(result.method, 'prun_fleet_get_state');
    assert.deepEqual(result.params, { refreshRoutes: false });

    // The host instance keeps working on its own.
    const hostResult = await hostBridge.call('prun_status', {});
    assert.equal(hostResult.relayed, true);
    assert.equal(hostResult.method, 'prun_status');
  } finally {
    if (extWs !== undefined) {
      extWs.terminate();
    }
    await clientBridge.close();
    await hostBridge.close();
  }
});

test('FLEET safety guardrails: schema params passthrough and INSUFFICIENT_ORIGIN_STOCK / PRICE_TOO_HIGH error propagation', async () => {
  const token = 'fleet-guardrails-test-token';
  const bridge = new WsBridge({
    port: 0,
    token,
    allowAnyOrigin: false,
    log: () => {},
  });
  await bridge.start();

  const mcpServer = createPrunMcpServer(bridge);
  const client = new Client({ name: 'guardrail-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  let extWs;
  const receivedCalls = [];

  try {
    // 1. Verify new guardrail parameters are exposed in MCP tool schemas.
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map(t => [t.name, t]));
    assert.equal(
      'forceAssign' in byName.get('prun_fleet_create_route').inputSchema.properties,
      true,
    );
    assert.equal(
      'forceAssign' in byName.get('prun_fleet_manage_route').inputSchema.properties,
      true,
    );
    assert.equal(
      'maxPremiumPercent' in byName.get('prun_fleet_purchase').inputSchema.properties,
      true,
    );
    assert.equal(
      'confirmHighPrice' in byName.get('prun_fleet_purchase').inputSchema.properties,
      true,
    );

    const conn = await connectAndAuthenticate(bridge.getPort(), token, {
      companyCode: 'ACME',
      allowWrite: true,
    });
    extWs = conn.ws;
    assert.equal(conn.ack.ok, true);

    extWs.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type !== 'request') {
        return;
      }
      receivedCalls.push({ method: msg.method, params: msg.params });

      if (msg.method === 'prun_fleet_create_route') {
        if (msg.params?.assignShip === true && msg.params?.forceAssign !== true) {
          extWs.send(
            JSON.stringify({
              type: 'response',
              id: msg.id,
              ok: true,
              result: {
                routeId: 'route-1',
                naturalId: 'RT-01',
                assignedShip: null,
                assignBlocked: {
                  code: 'INSUFFICIENT_ORIGIN_STOCK',
                  message: '出发地库存不足，已跳过分配船只，请先购买补给后再分配',
                  origin: 'BEN',
                  requiredBill: { RAT: 500 },
                  originStock: { RAT: 100 },
                  shortfall: { RAT: 400 },
                },
              },
            }),
          );
          return;
        }
        extWs.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              routeId: 'route-2',
              naturalId: 'RT-02',
              assignedShip: msg.params?.ship ?? null,
              echoedForceAssign: msg.params?.forceAssign ?? false,
            },
          }),
        );
        return;
      }

      if (msg.method === 'prun_fleet_manage_route' && msg.params?.action === 'assign_ship') {
        if (msg.params?.forceAssign !== true) {
          extWs.send(
            JSON.stringify({
              type: 'response',
              id: msg.id,
              ok: false,
              error: {
                code: 'INSUFFICIENT_ORIGIN_STOCK',
                message: '出发地库存不足，请先购买补给后再分配船只',
                details: {
                  origin: 'BEN',
                  requiredBill: { RAT: 500, DW: 300 },
                  originStock: { RAT: 100, DW: 300 },
                  shortfall: { RAT: 400 },
                },
              },
            }),
          );
          return;
        }
        extWs.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              ok: true,
              action: 'assign_ship',
              routeId: msg.params.routeId,
              echoedForceAssign: msg.params.forceAssign,
            },
          }),
        );
        return;
      }

      if (msg.method === 'prun_fleet_purchase') {
        const highPriceItems = [
          {
            ticker: 'RAT',
            quantity: 400,
            unitPrice: 150,
            totalPrice: 60000,
            referenceAverage: 100,
            priceAverage: 100,
            vwap7d: 98,
            premiumPercent: 50,
            priceSource: 'cxob',
            averageSource: 'CI1:PriceAverage',
            fillableQuantity: 400,
            insufficientOrderBook: false,
            isHighPrice: true,
          },
        ];

        if (msg.params?.mode === 'execute' && msg.params?.confirmHighPrice !== true) {
          extWs.send(
            JSON.stringify({
              type: 'response',
              id: msg.id,
              ok: false,
              error: {
                code: 'PRICE_TOO_HIGH',
                message:
                  '部分补给物料当前价格高于均价过多，请向用户汇报数量、单价、总价并确认后再继续购买或修改 RT',
                details: {
                  currency: 'CIS',
                  highPriceThresholdPercent: msg.params?.maxPremiumPercent ?? 20,
                  totalEstimatedCost: 60000,
                  highPriceItems,
                  items: highPriceItems,
                },
              },
            }),
          );
          return;
        }

        extWs.send(
          JSON.stringify({
            type: 'response',
            id: msg.id,
            ok: true,
            result: {
              mode: msg.params?.mode ?? 'plan',
              echoedMaxPremiumPercent: msg.params?.maxPremiumPercent ?? null,
              echoedConfirmHighPrice: msg.params?.confirmHighPrice ?? null,
              pricing: {
                currency: 'CIS',
                highPriceThresholdPercent: msg.params?.maxPremiumPercent ?? 20,
                totalEstimatedCost: 60000,
                requiresPriceConfirmation: true,
                items: highPriceItems,
                highPriceItems,
              },
            },
          }),
        );
      }
    });

    // 2. prun_fleet_create_route passes forceAssign through and returns assignBlocked when stock is short.
    const createBlockedRes = await client.callTool({
      name: 'prun_fleet_create_route',
      arguments: {
        ship: 'SHIP-01',
        origin: 'BEN',
        planets: ['OT-580b'],
        assignShip: true,
        forceAssign: false,
      },
    });
    assert.equal(createBlockedRes.isError ?? false, false);
    const createBlockedPayload = JSON.parse(createBlockedRes.content[0].text);
    assert.equal(createBlockedPayload.assignedShip, null);
    assert.equal(createBlockedPayload.assignBlocked.code, 'INSUFFICIENT_ORIGIN_STOCK');
    assert.deepEqual(createBlockedPayload.assignBlocked.shortfall, { RAT: 400 });

    const createForcedRes = await client.callTool({
      name: 'prun_fleet_create_route',
      arguments: {
        ship: 'SHIP-01',
        origin: 'BEN',
        planets: ['OT-580b'],
        assignShip: true,
        forceAssign: true,
      },
    });
    assert.equal(createForcedRes.isError ?? false, false);
    const createForcedPayload = JSON.parse(createForcedRes.content[0].text);
    assert.equal(createForcedPayload.assignedShip, 'SHIP-01');
    assert.equal(createForcedPayload.echoedForceAssign, true);

    // 3. prun_fleet_manage_route propagates INSUFFICIENT_ORIGIN_STOCK with shortfall details and passes forceAssign through.
    const assignErrRes = await client.callTool({
      name: 'prun_fleet_manage_route',
      arguments: {
        routeId: 'route-1',
        action: 'assign_ship',
        ship: 'SHIP-01',
      },
    });
    assert.equal(assignErrRes.isError, true);
    const assignErrPayload = JSON.parse(assignErrRes.content[0].text);
    assert.equal(assignErrPayload.error.code, 'INSUFFICIENT_ORIGIN_STOCK');
    assert.deepEqual(assignErrPayload.error.details.shortfall, { RAT: 400 });
    assert.deepEqual(assignErrPayload.error.details.requiredBill, { RAT: 500, DW: 300 });

    const assignForcedRes = await client.callTool({
      name: 'prun_fleet_manage_route',
      arguments: {
        routeId: 'route-1',
        action: 'assign_ship',
        ship: 'SHIP-01',
        forceAssign: true,
      },
    });
    assert.equal(assignForcedRes.isError ?? false, false);
    const assignForcedPayload = JSON.parse(assignForcedRes.content[0].text);
    assert.equal(assignForcedPayload.ok, true);
    assert.equal(assignForcedPayload.echoedForceAssign, true);

    // 4. prun_fleet_purchase passes maxPremiumPercent & confirmHighPrice through and propagates PRICE_TOO_HIGH details.
    const priceErrRes = await client.callTool({
      name: 'prun_fleet_purchase',
      arguments: {
        mode: 'execute',
        routeId: 'route-1',
        maxPremiumPercent: 15,
        confirmHighPrice: false,
      },
    });
    assert.equal(priceErrRes.isError, true);
    const priceErrPayload = JSON.parse(priceErrRes.content[0].text);
    assert.equal(priceErrPayload.error.code, 'PRICE_TOO_HIGH');
    assert.equal(priceErrPayload.error.details.highPriceThresholdPercent, 15);
    assert.equal(priceErrPayload.error.details.totalEstimatedCost, 60000);
    assert.equal(priceErrPayload.error.details.highPriceItems.length, 1);
    assert.equal(priceErrPayload.error.details.highPriceItems[0].ticker, 'RAT');
    assert.equal(priceErrPayload.error.details.highPriceItems[0].quantity, 400);
    assert.equal(priceErrPayload.error.details.highPriceItems[0].unitPrice, 150);
    assert.equal(priceErrPayload.error.details.highPriceItems[0].totalPrice, 60000);
    assert.equal(priceErrPayload.error.details.highPriceItems[0].referenceAverage, 100);
    assert.equal(priceErrPayload.error.details.highPriceItems[0].premiumPercent, 50);

    const confirmedPurchaseRes = await client.callTool({
      name: 'prun_fleet_purchase',
      arguments: {
        mode: 'execute',
        routeId: 'route-1',
        maxPremiumPercent: 15,
        confirmHighPrice: true,
      },
    });
    assert.equal(confirmedPurchaseRes.isError ?? false, false);
    const confirmedPurchasePayload = JSON.parse(confirmedPurchaseRes.content[0].text);
    assert.equal(confirmedPurchasePayload.echoedMaxPremiumPercent, 15);
    assert.equal(confirmedPurchasePayload.echoedConfirmHighPrice, true);

    // 5. Verify exact RPC params forwarded over WS bridge.
    assert.deepEqual(
      receivedCalls.map(c => ({
        method: c.method,
        forceAssign: c.params.forceAssign,
        maxPremiumPercent: c.params.maxPremiumPercent,
        confirmHighPrice: c.params.confirmHighPrice,
      })),
      [
        {
          method: 'prun_fleet_create_route',
          forceAssign: false,
          maxPremiumPercent: undefined,
          confirmHighPrice: undefined,
        },
        {
          method: 'prun_fleet_create_route',
          forceAssign: true,
          maxPremiumPercent: undefined,
          confirmHighPrice: undefined,
        },
        {
          method: 'prun_fleet_manage_route',
          forceAssign: undefined,
          maxPremiumPercent: undefined,
          confirmHighPrice: undefined,
        },
        {
          method: 'prun_fleet_manage_route',
          forceAssign: true,
          maxPremiumPercent: undefined,
          confirmHighPrice: undefined,
        },
        {
          method: 'prun_fleet_purchase',
          forceAssign: undefined,
          maxPremiumPercent: 15,
          confirmHighPrice: false,
        },
        {
          method: 'prun_fleet_purchase',
          forceAssign: undefined,
          maxPremiumPercent: 15,
          confirmHighPrice: true,
        },
      ],
    );
  } finally {
    if (extWs !== undefined) {
      extWs.terminate();
    }
    await client.close();
    await mcpServer.close();
    await bridge.close();
  }
});

test('Client mode never sends plaintext token and rejects rogue host with invalid serverProof', async () => {
  const token = 'super-secret-token-for-mutual-auth';
  let observedHello = null;

  const rogueServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise(resolve => rogueServer.once('listening', resolve));
  const roguePort = rogueServer.address().port;

  const rogueServerNonce = crypto.randomBytes(32).toString('hex');
  rogueServer.on('connection', ws => {
    ws.send(
      JSON.stringify({
        type: 'challenge',
        protocolVersion: PROTOCOL_VERSION,
        serverNonce: rogueServerNonce,
      }),
    );
    ws.once('message', data => {
      observedHello = JSON.parse(data.toString('utf8'));
      ws.send(
        JSON.stringify({
          type: 'hello_ack',
          ok: true,
          serverVersion: SERVER_VERSION,
          serverProof: 'forged-proof',
        }),
      );
    });
  });

  const clientBridge = new WsBridge({
    port: roguePort,
    token,
    allowAnyOrigin: true,
    handshakeTimeoutMs: 1_000,
    log: () => {},
  });

  try {
    await assert.rejects(
      () => clientBridge.start(),
      err => err.message.includes('authentication failed'),
    );
    assert.notEqual(observedHello, null);
    assert.equal('token' in observedHello, false);
    assert.equal(typeof observedHello.clientNonce, 'string');
    assert.equal(
      observedHello.clientProof,
      computeMcpAuthProof(token, 'client', 'client', rogueServerNonce, observedHello.clientNonce),
    );
  } finally {
    await clientBridge.close();
    await new Promise(resolve => rogueServer.close(() => resolve()));
  }
});

test('Contract MCP tools expose schemas, annotations, PROTOCOL_VERSION=3, and forward params', async () => {
  assert.equal(PROTOCOL_VERSION, 3);
  const token = 'contract-tools-test-token';
  const bridge = new WsBridge({ port: 0, token, allowAnyOrigin: true, log: () => {} });
  await bridge.start();

  const mcpServer = createPrunMcpServer(bridge);
  const client = new Client({ name: 'contract-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  await client.connect(clientTransport);

  let extWs;
  const receivedCalls = [];

  try {
    const listed = await client.listTools();
    const byName = new Map(listed.tools.map(t => [t.name, t]));
    assert.deepEqual(
      listed.tools.map(t => t.name),
      EXPECTED_TOOLS,
    );
    assert.equal(byName.get('prun_contracts_list').annotations?.readOnlyHint, true);
    assert.equal(byName.get('prun_contracts_get').annotations?.readOnlyHint, true);
    assert.equal(byName.get('prun_contracts_pending_actions').annotations?.readOnlyHint, true);
    assert.equal(byName.get('prun_contracts_list_drafts').annotations?.readOnlyHint, true);
    assert.equal(byName.get('prun_contracts_draft').annotations?.readOnlyHint, false);
    assert.equal(byName.get('prun_contracts_prepare_depart').annotations?.readOnlyHint, false);
    assert.equal(byName.get('prun_contracts_fulfill').annotations?.destructiveHint, true);
    assert.equal(
      'confirmPriceDeviation' in byName.get('prun_contracts_draft').inputSchema.properties,
      true,
    );
    assert.equal('confirm' in byName.get('prun_contracts_fulfill').inputSchema.properties, true);

    const conn = await connectAndAuthenticate(bridge.getPort(), token, {
      companyCode: 'ACME',
      allowWrite: true,
    });
    extWs = conn.ws;
    extWs.on('message', raw => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type !== 'request') {
        return;
      }
      receivedCalls.push({ method: msg.method, params: msg.params });
      extWs.send(
        JSON.stringify({
          type: 'response',
          id: msg.id,
          ok: true,
          result: { echoedMethod: msg.method, echoedParams: msg.params },
        }),
      );
    });

    await client.callTool({
      name: 'prun_contracts_list',
      arguments: { category: 'haul', includeSummary: true },
    });
    await client.callTool({
      name: 'prun_contracts_draft',
      arguments: {
        mode: 'create',
        confirmPriceDeviation: true,
        config: {
          template: 'BUY',
          currency: 'ICA',
          location: 'HRT',
          items: [{ commodity: 'RAT', amount: 10, price: 150 }],
        },
      },
    });
    await client.callTool({
      name: 'prun_contracts_fulfill',
      arguments: { mode: 'execute', localId: 'CONT-1', confirm: true },
    });

    assert.deepEqual(
      receivedCalls.map(c => c.method),
      ['prun_contracts_list', 'prun_contracts_draft', 'prun_contracts_fulfill'],
    );
    assert.equal(receivedCalls[0].params.category, 'haul');
    assert.equal(receivedCalls[1].params.confirmPriceDeviation, true);
    assert.equal(receivedCalls[1].params.config.template, 'BUY');
    assert.equal(receivedCalls[2].params.confirm, true);
  } finally {
    if (extWs !== undefined) {
      extWs.terminate();
    }
    await client.close();
    await mcpServer.close();
    await bridge.close();
  }
});
