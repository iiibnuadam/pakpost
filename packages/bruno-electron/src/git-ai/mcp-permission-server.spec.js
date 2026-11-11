const net = require('net');
const { spawn } = require('child_process');

// Integrasi nyata: spawn mcp-permission-server.js sebagai proses anak,
// berpura-pura jadi Electron main di socket loopback, dan periksa siklus
// MCP tools/call -> permission -> decision.

const SCRIPT = require.resolve('./mcp-permission-server.js');

const startHarness = () => {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const token = 'test-token';
      const child = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, BRUNO_PERM_PORT: String(port), BRUNO_PERM_TOKEN: token }
      });
      child.unref();
      let stdoutBuf = '';
      const mcpResponses = [];
      const permissionRequests = [];
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString();
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.trim()) {
            mcpResponses.push(JSON.parse(line));
          }
        }
      });
      child.on('error', reject);
      server.on('connection', (socket) => {
        socket.setEncoding('utf8');
        let buf = '';
        socket.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (line.trim()) {
              permissionRequests.push(JSON.parse(line));
            }
          }
        });
        resolve({ child, socket, server, mcpResponses, permissionRequests });
      });
    });
  });
};

const sendMcp = (child, msg) => child.stdin.write(JSON.stringify(msg) + '\n');

const waitFor = (predicate, timeoutMs = 8000) => {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const hit = predicate();
      if (hit) {
        resolve(hit);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error('waitFor timed out'));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
};

describe('git-ai/mcp-permission-server', () => {
  jest.setTimeout(20000);

  let harness;

  afterEach(() => {
    if (harness) {
      harness.child.kill('SIGKILL');
      harness.child.stdout.removeAllListeners();
      harness.socket.destroy();
      harness.server.close();
      harness.server.unref();
      harness = null;
    }
  });

  it('answers the mcp handshake and bridges a tool call to a decision', async () => {
    harness = await startHarness();
    const { child, socket, mcpResponses, permissionRequests } = harness;

    sendMcp(child, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    await waitFor(() => mcpResponses.find((r) => r.id === 0 && r.result?.serverInfo?.name === 'bruno-permission'));

    sendMcp(child, { jsonrpc: '2.0', method: 'notifications/initialized' });
    sendMcp(child, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await waitFor(() => mcpResponses.find((r) => r.id === 1 && r.result?.tools?.[0]?.name === 'bruno_permission'));

    const callPromise = (() => {
      sendMcp(child, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'bruno_permission', arguments: { tool_name: 'Write', input: { file_path: '/a' }, tool_use_id: 'tu1' } }
      });
      return waitFor(() => mcpResponses.find((r) => r.id === 2));
    })();

    const request = await waitFor(() => permissionRequests.find((m) => m.type === 'permission'));
    expect(request).toMatchObject({ toolName: 'Write', toolUseId: 'tu1' });

    socket.write(JSON.stringify({ type: 'decision', requestId: request.requestId, approved: true }) + '\n');

    const response = await callPromise;
    expect(response.result.isError).toBe(false);
    const decisionText = response.result.content[0].text;
    expect(JSON.parse(decisionText)).toEqual({ behavior: 'allow' });
  });

  it('returns deny when the host rejects', async () => {
    harness = await startHarness();
    const { child, socket, mcpResponses, permissionRequests } = harness;

    sendMcp(child, { jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
    await waitFor(() => mcpResponses.find((r) => r.id === 0));

    const callPromise = (() => {
      sendMcp(child, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'bruno_permission', arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' } } }
      });
      return waitFor(() => mcpResponses.find((r) => r.id === 5));
    })();

    const request = await waitFor(() => permissionRequests.find((m) => m.type === 'permission'));
    socket.write(
      JSON.stringify({ type: 'decision', requestId: request.requestId, approved: false, message: 'no way' }) + '\n'
    );

    const response = await callPromise;
    expect(JSON.parse(response.result.content[0].text)).toEqual({ behavior: 'deny', message: 'no way' });
  });
});
