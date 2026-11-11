/**
 * Manager sesi chat AI interaktif: satu proses CLI agent persisten per
 * (workspace, chat session). Menggabungkan transport provider (claude
 * stream-json / kimi acp) dengan:
 * - forwarding unified event ke renderer (main:ai-chat-event, streamId =
 *   chatSessionId),
 * - antrian keputusan permission (mode approval -> tunggu renderer; mode
 *   auto-edits -> jawab otomatis untuk tool edit-like pada kimi),
 * - lifecycle: idle timeout, dispose saat sesi dihapus / app quit.
 */

const { KimiAcpTransport, isEditLikeTool } = require('./kimi-acp');
const { ClaudeStreamJsonTransport } = require('./claude-stream-json');

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

// Provider dengan transport interaktif: claude pakai stream-json + MCP
// permission bridge; kimi dan antigravity (agy) pakai ACP namespaced.
const INTERACTIVE_PROVIDER_IDS = ['claude', 'kimi', 'antigravity'];

const isInteractiveProvider = (providerId) => INTERACTIVE_PROVIDER_IDS.includes(providerId);

class InteractiveSession {
  constructor({ key, chatSessionId, workspacePath, providerId, binaryPath, mode, model, effort, cliSessionId, emit }) {
    this.key = key;
    this.chatSessionId = chatSessionId;
    this.workspacePath = workspacePath;
    this.providerId = providerId;
    this.binaryPath = binaryPath;
    this.mode = mode === 'auto' ? 'auto' : 'approval';
    this.model = model || null;
    this.effort = effort || null;
    this.cliSessionId = cliSessionId || null;
    this.emit = emit;
    this.transport = null;
    this.busy = false;
    this.needsRespawn = false;
    this.idleTimer = null;
    this.pendingPermissions = new Map(); // requestId -> { decide, timer }
  }

  _touch() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  _clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  _onEvent(evt) {
    if (evt.type === 'session' && evt.sessionId) {
      this.cliSessionId = evt.sessionId;
    }
    this.emit(evt);
  }

  _onPermission = (desc, decide) => {
    this._touch();
    // Mode auto-edits (provider ACP): edit-like tool dijawab otomatis; lainnya
    // tetap UI. Claude menangani auto-edits sendiri lewat --permission-mode
    // acceptEdits, sehingga permintaan yang sampai ke bridge selalu diteruskan
    // ke UI.
    if (this.mode === 'auto' && this.providerId !== 'claude' && isEditLikeTool(desc.toolName)) {
      decide({ optionId: 'approve_once', auto: true });
      return;
    }
    const timer = setTimeout(() => {
      if (this.pendingPermissions.delete(desc.requestId)) {
        decide(this._isAcp() ? { optionId: 'reject', auto: true } : { approved: false, auto: true });
      }
    }, PERMISSION_TIMEOUT_MS);
    timer.unref?.();
    this.pendingPermissions.set(desc.requestId, { decide, desc, timer });
    this.emit({
      type: 'permission',
      requestId: desc.requestId,
      toolCallId: desc.toolCallId,
      toolName: desc.toolName,
      title: desc.title,
      summary: desc.summary,
      options: desc.options
    });
  };

  _createTransport() {
    const common = {
      binaryPath: this.binaryPath,
      workspacePath: this.workspacePath,
      onEvent: (evt) => this._onEvent(evt),
      onPermission: this._onPermission
    };
    if (this.providerId === 'kimi' || this.providerId === 'antigravity') {
      return new KimiAcpTransport({ ...common, mode: this.mode });
    }
    return new ClaudeStreamJsonTransport({
      ...common,
      cliSessionId: this.cliSessionId,
      mode: this.mode,
      model: this.model,
      effort: this.effort
    });
  }

  /** Pastikan transport hidup (dipakai handler model-list tanpa kirim pesan). */
  async start() {
    await this._ensureTransport();
    // Kimi tak punya flag model saat spawn — terapkan preferensi lewat
    // session/set_model setelah session dibuat.
    if (this._isAcp() && this.model && typeof this.transport?.setModel === 'function') {
      await this.transport.setModel(this.model).catch(() => false);
    }
  }

  getModels() {
    if (this._isAcp()) {
      return this.transport?.models || [];
    }
    return [];
  }

  async _ensureTransport() {
    if (this.needsRespawn && this.transport) {
      this.transport.dispose();
      this.transport = null;
      this.needsRespawn = false;
    }
    if (!this.transport) {
      this.transport = this._createTransport();
      await this.transport.start();
    }
    return this.transport;
  }

  async send(text) {
    if (this.busy) {
      throw new Error('A turn is already running for this chat session');
    }
    this.busy = true;
    this._clearIdle();
    try {
      const transport = await this._ensureTransport();
      if (this.mode === 'auto' && typeof transport.setMode === 'function') {
        await transport.setMode(this.mode).catch(() => {});
      }
      const result = await transport.sendMessage(text);
      return result;
    } finally {
      this.busy = false;
      this._touch();
      // Turn selesai/berhenti — permission yang belum terjawab ditolak otomatis
      // supaya UI tidak menggantung menunggu kartu yang tak akan datang.
      for (const [requestId, entry] of this.pendingPermissions) {
        if (entry.timer) {
          clearTimeout(entry.timer);
        }
        if (this._isAcp()) {
          entry.decide({ optionId: 'reject', auto: true });
        } else {
          entry.decide({ approved: false, message: 'Turn ended before a decision.', auto: true });
        }
        this.pendingPermissions.delete(requestId);
        this.emit({
          type: 'permission_resolved',
          requestId,
          toolName: entry.desc?.toolName,
          title: entry.desc?.title,
          outcome: 'reject',
          auto: true
        });
      }
    }
  }

  /** Provider ACP (kimi/antigravity) menjawab permission lewat optionId. */
  _isAcp() {
    return this.providerId !== 'claude';
  }

  respondPermission(requestId, { optionId, message } = {}) {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry) {
      return false;
    }
    this.pendingPermissions.delete(requestId);
    if (entry.timer) {
      clearTimeout(entry.timer);
    }
    if (this._isAcp()) {
      entry.decide({ optionId: optionId || 'reject' });
    } else {
      entry.decide({ approved: optionId !== 'reject', message });
    }
    return true;
  }

  setMode(mode) {
    const next = mode === 'auto' ? 'auto' : 'approval';
    if (next === this.mode) {
      return;
    }
    this.mode = next;
    if (this.providerId === 'claude') {
      // Mode claude hidup di flag spawn — respawn saat turn berikutnya.
      this.needsRespawn = true;
    } else if (this.transport && typeof this.transport.setMode === 'function') {
      this.transport.setMode(next).catch(() => {});
    }
  }

  /**
   * Ganti model. Kimi: native via session/set_model (tanpa restart). Claude:
   * flag spawn — respawn dengan --resume saat turn berikutnya. null/'' =
   * default CLI.
   */
  async setModel(modelId) {
    const next = modelId || null;
    this.model = next;
    if (!this.transport) {
      return true;
    }
    if (this._isAcp()) {
      return this.transport.setModel(next);
    }
    if (typeof this.transport.setModel === 'function') {
      await this.transport.setModel(next);
      this.needsRespawn = true;
      return true;
    }
    return false;
  }

  hasPendingPermissions() {
    return this.pendingPermissions.size > 0;
  }

  stop() {
    this.transport?.stop();
  }

  dispose() {
    this._clearIdle();
    for (const [requestId, entry] of this.pendingPermissions) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      if (this._isAcp()) {
        entry.decide({ optionId: 'reject', auto: true });
      } else {
        entry.decide({ approved: false, message: 'Session closed.', auto: true });
      }
    }
    this.pendingPermissions.clear();
    if (this.transport) {
      this.transport.dispose();
      this.transport = null;
    }
  }
}

class InteractiveSessionManager {
  constructor() {
    this.sessions = new Map(); // key -> InteractiveSession
  }

  _key(workspaceKey, chatSessionId) {
    return `${workspaceKey || '_default'}::${chatSessionId}`;
  }

  get({ workspaceKey, chatSessionId }) {
    return this.sessions.get(this._key(workspaceKey, chatSessionId));
  }

  /**
   * Ambil sesi yang ada, atau buat baru. `emit(evt)` dipasang ulang setiap
   * pemanggil (sender webContents bisa berbeda per invoke).
   */
  acquire({ workspaceKey, chatSessionId, workspacePath, providerId, binaryPath, mode, model, effort, cliSessionId, emit }) {
    const key = this._key(workspaceKey, chatSessionId);
    let session = this.sessions.get(key);
    if (session) {
      session.emit = emit;
      if (mode && mode !== session.mode) {
        session.setMode(mode);
      }
      const nextModel = model || null;
      if (nextModel !== session.model) {
        session.setModel(nextModel).catch(() => {});
      }
      return session;
    }
    session = new InteractiveSession({
      key,
      chatSessionId,
      workspacePath,
      providerId,
      binaryPath,
      mode,
      model,
      effort,
      cliSessionId,
      emit
    });
    this.sessions.set(key, session);
    return session;
  }

  async models({ workspaceKey, chatSessionId }) {
    const session = this.get({ workspaceKey, chatSessionId });
    if (!session) {
      return { models: [] };
    }
    await session.start();
    return { models: session.getModels() };
  }

  setModel({ workspaceKey, chatSessionId, modelId }) {
    const session = this.get({ workspaceKey, chatSessionId });
    if (!session) {
      return Promise.resolve(false);
    }
    return session.setModel(modelId);
  }

  respondPermission({ workspaceKey, chatSessionId, requestId, optionId, message }) {
    const session = this.get({ workspaceKey, chatSessionId });
    if (!session) {
      return false;
    }
    return session.respondPermission(requestId, { optionId, message });
  }

  stop({ workspaceKey, chatSessionId }) {
    this.get({ workspaceKey, chatSessionId })?.stop();
  }

  setMode({ workspaceKey, chatSessionId, mode }) {
    this.get({ workspaceKey, chatSessionId })?.setMode(mode);
  }

  dispose({ workspaceKey, chatSessionId }) {
    const key = this._key(workspaceKey, chatSessionId);
    const session = this.sessions.get(key);
    if (session) {
      session.dispose();
      this.sessions.delete(key);
    }
  }

  disposeWorkspace(workspaceKey) {
    const prefix = `${workspaceKey || '_default'}::`;
    for (const [key, session] of this.sessions) {
      if (key.startsWith(prefix)) {
        session.dispose();
        this.sessions.delete(key);
      }
    }
  }

  disposeAll() {
    for (const session of this.sessions.values()) {
      session.dispose();
    }
    this.sessions.clear();
  }
}

module.exports = {
  InteractiveSessionManager,
  InteractiveSession,
  isInteractiveProvider,
  IDLE_TIMEOUT_MS
};
