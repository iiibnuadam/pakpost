/**
 * MCP permission bridge — proses anak yang di-spawn Claude Code
 * (--mcp-config). Bicara MCP protocol di stdio; tiap pemanggilan tool
 * `bruno_permission` diteruskan ke Electron main lewat TCP loopback
 * (127.0.0.1, port acak, one-time token via env) dan menunggu keputusan
 * sebelum membalas hasil ke Claude.
 *
 * Kontrak (terverifikasi claude 2.1.x):
 * - Tool harus dipanggil dengan nama fully-qualified `mcp__bruno__bruno_permission`
 *   lewat flag `--permission-prompt-tool`.
 * - Argument: { tool_name, input, tool_use_id }.
 * - Hasil: teks JSON `{"behavior":"allow"|"deny", "message"?: "..."}`.
 *
 * Env dari parent: BRUNO_PERM_PORT, BRUNO_PERM_TOKEN.
 * Protokol ke parent: satu JSON line per pesan.
 *   anak -> parent: { type:'permission', requestId, toolName, input, toolUseId }
 *   parent -> anak: { type:'decision', requestId, approved, message? }
 */

const net = require('net');

const PORT = Number(process.env.BRUNO_PERM_PORT || 0);
const TOKEN = process.env.BRUNO_PERM_TOKEN || '';
const DECISION_TIMEOUT_MS = 10 * 60 * 1000;

let seq = 0;
const pendingDecisions = new Map(); // requestId -> { respond, timer }
let socket = null;
let socketReady = false;
const queued = [];

const connectToParent = () => {
  return new Promise((resolve, reject) => {
    if (!PORT) {
      reject(new Error('BRUNO_PERM_PORT missing'));
      return;
    }
    const s = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
      s.write(JSON.stringify({ type: 'hello', token: TOKEN }) + '\n');
      resolve(s);
    });
    s.on('error', reject);
  });
};

const sendToParent = (msg) => {
  const line = JSON.stringify(msg) + '\n';
  if (socketReady && socket) {
    socket.write(line);
  } else {
    queued.push(line);
  }
};

const flushQueued = () => {
  while (queued.length && socket) {
    socket.write(queued.shift());
  }
};

const handleParentLine = (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    return;
  }
  if (msg?.type !== 'decision') {
    return;
  }
  const entry = pendingDecisions.get(msg.requestId);
  if (!entry) {
    return;
  }
  pendingDecisions.delete(msg.requestId);
  clearTimeout(entry.timer);
  entry.respond({ approved: Boolean(msg.approved), message: msg.message });
};

// --- MCP protocol (stdio, newline-delimited JSON-RPC) ---

let buffer = '';
const mcpRespond = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');

const handleMcpLine = (line) => {
  if (!line) {
    return;
  }
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    return;
  }
  const { id, method, params } = msg;

  if (method === 'initialize') {
    mcpRespond({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'bruno-permission', version: '1.0.0' }
      }
    });
    return;
  }

  if (method === 'notifications/initialized') {
    return;
  }

  if (method === 'tools/list') {
    mcpRespond({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'bruno_permission',
            description: 'Asks the Bruno host to approve or deny a tool call.',
            inputSchema: {
              type: 'object',
              properties: {
                tool_name: { type: 'string' },
                input: { type: 'object' },
                tool_use_id: { type: 'string' }
              },
              required: ['tool_name', 'input'],
              additionalProperties: true
            }
          }
        ]
      }
    });
    return;
  }

  if (method === 'tools/call' && params?.name === 'bruno_permission') {
    const args = params.arguments || {};
    const requestId = `perm-${Date.now()}-${++seq}`;
    mcpRespondLater(id, requestId, args);
    return;
  }

  if (id !== undefined && method) {
    mcpRespond({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
};

const mcpRespondLater = (mcpId, requestId, args) => {
  sendToParent({
    type: 'permission',
    requestId,
    toolName: args.tool_name || 'tool',
    input: args.input || {},
    toolUseId: args.tool_use_id || null
  });

  const timer = setTimeout(() => {
    if (!pendingDecisions.has(requestId)) {
      return;
    }
    pendingDecisions.delete(requestId);
    finishMcpCall(mcpId, { approved: false, message: 'Permission decision timed out.' });
  }, DECISION_TIMEOUT_MS);

  pendingDecisions.set(requestId, {
    timer,
    respond: (decision) => finishMcpCall(mcpId, decision)
  });
};

const finishMcpCall = (mcpId, decision) => {
  const result = { behavior: decision.approved ? 'allow' : 'deny' };
  if (decision.message) {
    result.message = decision.message;
  }
  mcpRespond({
    jsonrpc: '2.0',
    id: mcpId,
    result: {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      isError: false
    }
  });
};

process.stdin.on('data', (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleMcpLine(line.trim());
  }
});

process.stdin.on('end', () => process.exit(0));

connectToParent()
  .then((s) => {
    socket = s;
    let parentBuf = '';
    s.on('data', (chunk) => {
      parentBuf += chunk.toString();
      let idx;
      while ((idx = parentBuf.indexOf('\n')) !== -1) {
        const line = parentBuf.slice(0, idx);
        parentBuf = parentBuf.slice(idx + 1);
        handleParentLine(line.trim());
      }
    });
    s.on('close', () => {
      // Main process menjauh — tolak semua keputusan yang masih menunggu lalu mati.
      for (const [, entry] of pendingDecisions) {
        clearTimeout(entry.timer);
        entry.respond({ approved: false, message: 'Host disconnected.' });
      }
      pendingDecisions.clear();
      setTimeout(() => process.exit(0), 50);
    });
    socketReady = true;
    flushQueued();
  })
  .catch((err) => {
    process.stderr.write(`bruno permission bridge: ${err?.message || err}\n`);
    process.exit(1);
  });
