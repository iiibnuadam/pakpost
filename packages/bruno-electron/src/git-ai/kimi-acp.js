/**
 * Transport ACP (Agent Client Protocol) untuk CLI dengan method namespaced
 * (`session/new`, `session/prompt`, ...). Dipakai dua provider:
 * - Kimi CLI (`kimi acp`) — terverifikasi kimi 2.5.2
 * - Antigravity CLI (`agy acp`) — terverifikasi agy 1.5.4; tool_call membawa
 *   `name` + `args` serta `title` + `rawInput`, permission options allow/deny.
 *
 * Bentuk protokol (kimi, agy mengikuti dengan variasi kecil):
 * - initialize -> {protocolVersion, agentCapabilities, authMethods, ...}
 * - session/new {cwd} -> {sessionId, configOptions} (agy juga `models`)
 * - session/prompt {sessionId, prompt:[{type:'text',text}]} -> resolve
 *   {stopReason} saat turn selesai; selama berjalan agent mengirim notifikasi
 *   `session/update` (agent_thought_chunk, tool_call, tool_call_update,
 *   agent_message_chunk, usage_update).
 * - session/request_permission (agent->client) membawa options
 *   [{optionId, name, kind: allow_once|allow_always|reject_once}] + toolCall;
 *   jawaban {outcome:{type:'selected', optionId}}.
 * - session/cancel, session/load (resume), session/set_model {sessionId,
 *   modelId}, session/set_mode (best-effort).
 *
 * Semua peristiwa diterjemahkan ke unified event (lihat interactive-session.js).
 */

const { spawn } = require('child_process');

const INIT_TIMEOUT_MS = 30 * 1000;
const PROMPT_TIMEOUT_MS = 15 * 60 * 1000;

let permSeq = 0;

// Tool yang aman dijawab otomatis pada mode auto-edits.
const EDIT_LIKE_RE = /edit|write|notebook|patch/i;

const isEditLikeTool = (toolName) => EDIT_LIKE_RE.test(String(toolName || ''));

const summarizeToolInput = (input) => {
  const obj = input && typeof input === 'object' ? input : {};
  if (typeof obj.command === 'string' && obj.command) {
    return obj.command.length > 160 ? `${obj.command.slice(0, 160)}…` : obj.command;
  }
  // Antigravity: run_command memakai CommandLine, write_file memakai Path.
  if (typeof obj.CommandLine === 'string' && obj.CommandLine) {
    return obj.CommandLine.length > 160 ? `${obj.CommandLine.slice(0, 160)}…` : obj.CommandLine;
  }
  if (typeof obj.file_path === 'string' && obj.file_path) {
    return obj.file_path;
  }
  if (typeof obj.Path === 'string' && obj.Path) {
    return obj.Path;
  }
  if (typeof obj.path === 'string' && obj.path) {
    return obj.path;
  }
  try {
    const json = JSON.stringify(obj);
    return json.length > 160 ? `${json.slice(0, 160)}…` : json;
  } catch (err) {
    return '';
  }
};

const normalizeRaw = (raw) => {
  if (raw == null) {
    return '';
  }
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw
      .map((part) => {
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') {
            return part.text;
          }
          if (part.content && typeof part.content.text === 'string') {
            return part.content.text;
          }
        }
        return String(part ?? '');
      })
      .join('');
  }
  try {
    return JSON.stringify(raw);
  } catch (err) {
    return String(raw);
  }
};

class KimiAcpTransport {
  constructor({ binaryPath, workspacePath, mode, onEvent, onPermission }) {
    this.binaryPath = binaryPath;
    this.workspacePath = workspacePath;
    this.mode = mode === 'auto' ? 'auto' : 'approval';
    this.onEvent = onEvent || (() => {});
    this.onPermission = onPermission || ((_desc, decide) => decide({ optionId: 'reject' }));
    this.child = null;
    this.sessionId = null;
    this.rpcId = 0;
    this.pending = new Map(); // rpcId -> {resolve, reject, timer, method}
    this.buffer = '';
    this.alive = false;
    this.starting = null;
    this.tools = new Map(); // toolCallId -> {title, rawInput}
    this.models = []; // [{value, name}] dari configOptions session/new
  }

  _sendRpc(method, params, { timeoutMs = INIT_TIMEOUT_MS, notification = false } = {}) {
    if (!this.child || !this.alive) {
      return Promise.reject(new Error('Kimi ACP process is not running'));
    }
    const msg = { jsonrpc: '2.0', method, params };
    if (!notification) {
      msg.id = ++this.rpcId;
    }
    this.child.stdin.write(JSON.stringify(msg) + '\n');
    if (notification) {
      return Promise.resolve(null);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(msg.id);
        reject(new Error(`Kimi ACP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(msg.id, { resolve, reject, timer, method });
    });
  }

  _handleMessage(msg) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `Kimi ACP error on ${entry.method}`));
        } else {
          entry.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method === 'session/update') {
      this._handleUpdate(msg.params);
      return;
    }

    if (msg.method === 'session/request_permission') {
      this._handlePermissionRequest(msg.id, msg.params);
      return;
    }

    // Request lain dari agent yang belum kita dukung — tolak sopan.
    if (msg.id !== undefined && msg.method) {
      this.child?.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported: ${msg.method}` } }) + '\n'
      );
    }
  }

  _handleUpdate(params) {
    const update = params?.update || {};
    // agy membawa `name` + `args`; kimi `title` + content. Samakan ke title.
    const toolTitle = update.title || update.name || 'tool';
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = update.content?.text;
        if (text) {
          this.onEvent({ type: 'delta', text });
        }
        break;
      }
      case 'agent_thought_chunk': {
        const text = update.content?.text;
        if (text) {
          this.onEvent({ type: 'thought', text });
        }
        break;
      }
      case 'tool_call': {
        this.tools.set(update.toolCallId, { title: toolTitle, rawInput: update.rawInput || update.args || null });
        this.onEvent({
          type: 'tool_call',
          toolCallId: update.toolCallId,
          toolName: toolTitle,
          title: toolTitle,
          kind: update.kind || null,
          rawInput: (update.rawInput || update.args) ? JSON.stringify(update.rawInput || update.args) : ''
        });
        break;
      }
      case 'tool_call_update': {
        const prev = this.tools.get(update.toolCallId) || { title: toolTitle, rawInput: null };
        const rawInput = update.rawInput || update.args || prev.rawInput;
        if (rawInput && !prev.rawInput) {
          prev.rawInput = rawInput;
          this.tools.set(update.toolCallId, prev);
        }
        const status = update.status === 'completed' ? 'completed' : update.status === 'failed' ? 'error' : 'running';
        this.onEvent({
          type: 'tool_update',
          toolCallId: update.toolCallId,
          toolName: update.title || update.name || prev.title,
          title: update.title || update.name || prev.title,
          status,
          rawInput: rawInput ? JSON.stringify(rawInput) : '',
          rawOutput: normalizeRaw(update.rawOutput ?? update.result ?? update.content)
        });
        break;
      }
      default:
        break;
    }
  }

  _handlePermissionRequest(rpcId, params) {
    const toolCall = params?.toolCall || {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const requestId = `acp-${++permSeq}`;
    // agy membawa `name` (write_file, run_command); kimi hanya `title`.
    const toolName = toolCall.name || toolCall.title || 'tool';
    this.onEvent({
      type: 'tool_call',
      toolCallId: toolCall.toolCallId || requestId,
      toolName,
      title: toolCall.title || toolName,
      kind: toolCall.kind || null,
      rawInput: toolCall.rawInput ? JSON.stringify(toolCall.rawInput) : ''
    });
    this.onPermission(
      {
        requestId,
        toolCallId: toolCall.toolCallId || null,
        toolName,
        title: toolCall.title || toolName,
        summary: summarizeToolInput(toolCall.rawInput),
        options
      },
      (resolution) => {
        const optionId
          = resolution?.optionId
            || (resolution?.approved ? 'approve_once' : 'reject');
        const outcome = options.some((o) => o.optionId === optionId) ? optionId : options[0]?.optionId;
        this.child?.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcId,
            result: { outcome: { type: 'selected', optionId: outcome } }
          }) + '\n'
        );
        this.onEvent({
          type: 'permission_resolved',
          requestId,
          toolName,
          title: toolCall.title || toolName,
          outcome,
          auto: Boolean(resolution?.auto)
        });
      }
    );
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
    this.child = spawn(this.binaryPath, ['acp'], {
      cwd: this.workspacePath,
      env: { ...process.env },
      shell: false,
      windowsHide: true
    });
    this.alive = true;
    this.buffer = '';

    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk.toString();
      let idx;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) {
          continue;
        }
        try {
          this._handleMessage(JSON.parse(line));
        } catch (err) {
          // baris non-JSON — abaikan
        }
      }
    });

    this.child.stderr.on('data', () => {});

    this.child.on('error', (err) => {
      this.alive = false;
      this._rejectAllPending(new Error(`Failed to start kimi acp: ${err?.message || err}`));
    });

    this.child.on('close', () => {
      const wasAlive = this.alive;
      this.alive = false;
      if (wasAlive) {
        this._rejectAllPending(new Error('Kimi ACP process exited unexpectedly'));
      }
    });

    await this._sendRpc('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs: INIT_TIMEOUT_MS });
    const result = await this._sendRpc('session/new', { cwd: this.workspacePath, mcpServers: [] }, { timeoutMs: INIT_TIMEOUT_MS });
    this._applySessionNew(result);
    await this._applyMode();
  }

  _applySessionNew(result) {
    this.sessionId = result?.sessionId || null;
    // agy menyediakan variant effort penuh di models.availableModels
    // (gemini-4-argon-high, dst); kimi menyediakan configOptions. Utamakan
    // availableModels bila ada.
    const available = result?.models?.availableModels;
    if (Array.isArray(available) && available.length) {
      this.models = available.map((m) => ({ value: m.modelId, name: m.name || m.modelId }));
      return;
    }
    const modelOption = (result?.configOptions || []).find((o) => o?.id === 'model');
    this.models = Array.isArray(modelOption?.options)
      ? modelOption.options.map((o) => ({ value: o.value, name: o.name || o.value }))
      : [];
  }

  _rejectAllPending(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async _applyMode() {
    if (!this.sessionId) {
      return;
    }
    // Bentuk params session/set_mode tidak terdokumentasi — best-effort; bila
    // salah, fallback klasifikasi client-side di interactive-session tetap jalan.
    try {
      await this._sendRpc('session/set_mode', { sessionId: this.sessionId, mode: this.mode === 'auto' ? 'yolo' : 'default' });
    } catch (err) {
      // abaikan — mode tetap ditegakkan client-side saat request_permission datang
    }
  }

  async setMode(mode) {
    this.mode = mode === 'auto' ? 'auto' : 'approval';
    if (this.alive) {
      await this._applyMode();
    }
  }

  /**
   * Ganti model di tengah session (native ACP). `modelId` null/'' kembali ke
   * default CLI. Daftar id yang valid ada di `this.models` setelah start.
   */
  async setModel(modelId) {
    if (!this.sessionId) {
      return false;
    }
    try {
      await this._sendRpc('session/set_model', {
        sessionId: this.sessionId,
        modelId: modelId || this.models?.[0]?.value || ''
      });
      return true;
    } catch (err) {
      return false;
    }
  }

  async sendMessage(text) {
    await this.start();
    const result = await this._sendRpc(
      'session/prompt',
      { sessionId: this.sessionId, prompt: [{ type: 'text', text: String(text) }] },
      { timeoutMs: PROMPT_TIMEOUT_MS }
    );
    this.onEvent({ type: 'turn_end', stopReason: result?.stopReason || null });
    return result;
  }

  stop() {
    if (this.child && this.alive) {
      this._sendRpc('session/cancel', { sessionId: this.sessionId }, { notification: true }).catch(() => {});
    }
  }

  dispose() {
    this.alive = false;
    this._rejectAllPending(new Error('Session disposed'));
    if (this.child) {
      try {
        this.child.kill('SIGTERM');
      } catch (err) {
        // proses sudah berakhir
      }
      this.child = null;
    }
  }
}

module.exports = {
  KimiAcpTransport,
  isEditLikeTool,
  summarizeToolInput
};
