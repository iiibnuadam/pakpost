/**
 * Transport interaktif untuk Claude Code: proses persisten
 * `-p --input-format stream-json --output-format stream-json --verbose`
 * dengan permission prompt didelegasikan ke MCP tool
 * `mcp__bruno__bruno_permission` (lihat mcp-permission-server.js).
 *
 * Event stdout (terverifikasi claude 2.1.x):
 * - {type:'system', subtype:'init', session_id, tools:[...]}
 * - {type:'assistant', message:{content:[{type:'text'|'tool_use', ...}]}}
 * - {type:'user', message:{content:[{type:'tool_result', tool_use_id,
 *   content, is_error}]}}
 * - event akhir turn: {type:'result', stop_reason:'end_turn', session_id, ...}
 * Multi-turn: tulis JSON line ke stdin:
 *   {type:'user', message:{role:'user', content:[{type:'text', text}]}}
 *
 * Mode permission (flag --permission-mode):
 * - 'approval' -> 'manual'     (semua tool lewat permission bridge)
 * - 'auto'     -> 'acceptEdits' (edit file auto; sisanya tetap lewat bridge)
 */

const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const TURN_TIMEOUT_MS = 15 * 60 * 1000;

let permSeq = 0;

const summarizeToolInput = (input) => {
  const obj = input && typeof input === 'object' ? input : {};
  if (typeof obj.command === 'string' && obj.command) {
    return obj.command.length > 160 ? `${obj.command.slice(0, 160)}…` : obj.command;
  }
  if (typeof obj.file_path === 'string' && obj.file_path) {
    return obj.file_path;
  }
  try {
    const json = JSON.stringify(obj);
    return json.length > 160 ? `${json.slice(0, 160)}…` : json;
  } catch (err) {
    return '';
  }
};

const normalizeToolResult = (content) => {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : String(part ?? '')))
      .join('');
  }
  return String(content ?? '');
};

class ClaudeStreamJsonTransport {
  constructor({ binaryPath, workspacePath, cliSessionId, mode, model, effort, onEvent, onPermission }) {
    this.binaryPath = binaryPath;
    this.workspacePath = workspacePath;
    this.cliSessionId = cliSessionId || null;
    this.mode = mode === 'auto' ? 'auto' : 'approval';
    this.model = model || null;
    this.effort = effort || null;
    this.onEvent = onEvent || (() => {});
    this.onPermission = onPermission || ((_desc, decide) => decide({ approved: false }));
    this.child = null;
    this.sessionId = null;
    this.buffer = '';
    this.alive = false;
    this.starting = null;
    this.turnTimer = null;
    this.turnReject = null;
    this.mcpServer = null;
    this.mcpSocket = null;
  }

  _buildMcpConfig(port, token) {
    // ELECTRON_RUN_AS_NODE memaksa binary Electron berperan sebagai node murni
    // sehingga bisa menjalankan script MCP standalone.
    return {
      mcpServers: {
        bruno: {
          command: process.execPath,
          args: [require.resolve('./mcp-permission-server.js')],
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            BRUNO_PERM_PORT: String(port),
            BRUNO_PERM_TOKEN: token
          }
        }
      }
    };
  }

  _startMcpBridge() {
    return new Promise((resolve, reject) => {
      const token = crypto.randomBytes(16).toString('hex');
      const server = net.createServer((socket) => {
        socket.setEncoding('utf8');
        let buf = '';
        let authed = false;
        socket.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (!line.trim()) {
              continue;
            }
            let msg;
            try {
              msg = JSON.parse(line);
            } catch (err) {
              continue;
            }
            if (!authed) {
              if (msg?.type === 'hello' && msg.token === token) {
                authed = true;
                this.mcpSocket = socket;
              } else {
                socket.end();
              }
              continue;
            }
            this._handlePermissionMessage(msg);
          }
        });
        socket.on('close', () => {
          if (this.mcpSocket === socket) {
            this.mcpSocket = null;
          }
        });
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        this.mcpServer = server;
        resolve({ port: address.port, token });
      });
    });
  }

  _handlePermissionMessage(msg) {
    if (msg?.type !== 'permission') {
      return;
    }
    const requestId = `claude-${++permSeq}`;
    const desc = {
      requestId,
      toolCallId: msg.toolUseId || null,
      toolName: msg.toolName || 'tool',
      title: msg.toolName || 'tool',
      summary: summarizeToolInput(msg.input),
      options: [
        { optionId: 'approve_once', name: 'Approve', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
      ]
    };
    this.onEvent({
      type: 'tool_call',
      toolCallId: desc.toolCallId || requestId,
      toolName: desc.toolName,
      title: desc.title,
      kind: null,
      rawInput: msg.input ? JSON.stringify(msg.input) : ''
    });
    this.onPermission(desc, (resolution) => {
      if (this.mcpSocket) {
        this.mcpSocket.write(
          JSON.stringify({
            type: 'decision',
            requestId: msg.requestId,
            approved: Boolean(resolution?.approved),
            message: resolution?.message
          }) + '\n'
        );
      }
      this.onEvent({
        type: 'permission_resolved',
        requestId,
        toolName: desc.toolName,
        title: desc.title,
        outcome: resolution?.approved ? 'approve_once' : 'reject',
        auto: Boolean(resolution?.auto)
      });
    });
  }

  _buildArgs(mcpConfig) {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', this.mode === 'auto' ? 'acceptEdits' : 'manual',
      '--permission-prompt-tool', 'mcp__bruno__bruno_permission',
      '--mcp-config', JSON.stringify(mcpConfig)
    ];
    if (this.cliSessionId) {
      args.push('--resume', this.cliSessionId);
    }
    if (this.model) {
      args.push('--model', this.model);
    }
    if (this.effort) {
      args.push('--effort', this.effort);
    }
    return args;
  }

  async start() {
    if (this.alive) {
      return;
    }
    if (this.starting) {
      return this.starting;
    }
    this.starting = this._start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async _start() {
    const { port, token } = await this._startMcpBridge();
    const mcpConfig = this._buildMcpConfig(port, token);

    this.child = spawn(this.binaryPath, this._buildArgs(mcpConfig), {
      cwd: this.workspacePath,
      env: { ...process.env },
      shell: false,
      windowsHide: true
    });
    this.alive = true;
    this.buffer = '';
    let stderrTail = '';

    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (line.trim()) {
          this._handleStdoutLine(line.trim());
        }
      }
    });

    this.child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-800);
    });

    this.child.on('error', (err) => {
      this.alive = false;
      this._failTurn(new Error(`Failed to start claude: ${err?.message || err}`));
    });

    this.child.on('close', (code) => {
      const wasAlive = this.alive;
      this.alive = false;
      if (wasAlive) {
        const detail = stderrTail ? ` Last output: ${stderrTail.slice(-300)}` : '';
        this._failTurn(new Error(`Claude CLI exited (code ${code ?? 'n/a'}).${detail}`));
      }
    });
  }

  _handleStdoutLine(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch (err) {
      return;
    }

    const sid = event.session_id;
    if (typeof sid === 'string' && sid && sid !== this.sessionId) {
      this.sessionId = sid;
      this.onEvent({ type: 'session', sessionId: sid });
    }

    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (!block) {
          continue;
        }
        if (block.type === 'text' && block.text) {
          this.onEvent({ type: 'delta', text: block.text });
        } else if (block.type === 'tool_use') {
          this.onEvent({
            type: 'tool_call',
            toolCallId: block.id,
            toolName: block.name || 'tool',
            title: block.name || 'tool',
            kind: null,
            rawInput: block.input ? JSON.stringify(block.input) : ''
          });
        }
      }
      return;
    }

    if (event.type === 'user' && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === 'tool_result') {
          this.onEvent({
            type: 'tool_update',
            toolCallId: block.tool_use_id,
            toolName: '',
            title: '',
            status: block.is_error ? 'error' : 'completed',
            rawOutput: normalizeToolResult(block.content)
          });
        }
      }
      return;
    }

    // Event akhir turn: {type:'result', stop_reason, ...} (defensif: juga cocokkan
    // event tanpa type yang membawa stop_reason + usage).
    if (event.type === 'result' || (event.stop_reason && event.usage)) {
      this._finishTurn(event.stop_reason || null);
    }
  }

  _finishTurn(stopReason) {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    const resolve = this.turnResolve;
    this.turnResolve = null;
    this.turnReject = null;
    this.onEvent({ type: 'turn_end', stopReason });
    resolve?.(stopReason);
  }

  _failTurn(err) {
    if (this.turnTimer) {
      clearTimeout(this.turnTimer);
      this.turnTimer = null;
    }
    const reject = this.turnReject;
    this.turnResolve = null;
    this.turnReject = null;
    if (reject) {
      this.onEvent({ type: 'error', message: err.message });
      reject(err);
    }
  }

  async setMode(mode) {
    // Claude: mode hidup di flag spawn — interactive-session akan respawn.
    this.mode = mode === 'auto' ? 'auto' : 'approval';
  }

  async setModel(model) {
    // Model claude dipasang lewat flag spawn — interactive-session respawn.
    this.model = model || null;
  }

  async sendMessage(text) {
    await this.start();
    const message = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: String(text) }] }
    };
    const done = new Promise((resolve, reject) => {
      this.turnResolve = resolve;
      this.turnReject = reject;
      this.turnTimer = setTimeout(() => {
        this._failTurn(new Error('Claude turn timed out.'));
      }, TURN_TIMEOUT_MS);
    });
    this.child.stdin.write(JSON.stringify(message) + '\n');
    const stopReason = await done;
    // Simpan sessionId untuk resume setelah stop/respawn.
    if (this.sessionId) {
      this.cliSessionId = this.sessionId;
    }
    return { stopReason };
  }

  stop() {
    // Claude stream-json tidak punya cancel per turn — bunuh proses;
    // turn berikutnya respawn dengan --resume <sessionId>.
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch (err) {
        // proses sudah berakhir
      }
    }
  }

  dispose() {
    this.alive = false;
    this._failTurn(new Error('Session disposed'));
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch (err) {
        // proses sudah berakhir
      }
      this.child = null;
    }
    if (this.mcpSocket) {
      try {
        this.mcpSocket.end();
      } catch (err) {
        // ignore
      }
      this.mcpSocket = null;
    }
    if (this.mcpServer) {
      this.mcpServer.close();
      this.mcpServer = null;
    }
  }
}

module.exports = {
  ClaudeStreamJsonTransport,
  summarizeToolInput
};
