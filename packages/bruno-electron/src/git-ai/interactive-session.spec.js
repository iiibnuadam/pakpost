const { InteractiveSession, isInteractiveProvider } = require('./interactive-session');

const makeSession = (overrides = {}) => {
  const events = [];
  const session = new InteractiveSession({
    key: 'ws::chat-1',
    chatSessionId: 'chat-1',
    workspacePath: '/tmp',
    providerId: 'kimi',
    binaryPath: '/tmp/kimi',
    mode: 'approval',
    emit: (evt) => events.push(evt),
    ...overrides
  });
  return { session, events };
};

describe('git-ai/interactive-session', () => {
  it('exposes interactive capability per provider', () => {
    expect(isInteractiveProvider('claude')).toBe(true);
    expect(isInteractiveProvider('kimi')).toBe(true);
    expect(isInteractiveProvider('antigravity')).toBe(true);
    expect(isInteractiveProvider('custom')).toBe(false);
  });

  it('auto-approves edit-like tools in auto mode for kimi', () => {
    const { session, events } = makeSession({ mode: 'auto' });
    const decisions = [];
    session._onPermission(
      { requestId: 'r1', toolName: 'Edit', title: 'Edit', summary: 'a.txt', options: [] },
      (resolution) => decisions.push(resolution)
    );
    expect(decisions).toEqual([{ optionId: 'approve_once', auto: true }]);
    expect(events.filter((e) => e.type === 'permission')).toHaveLength(0);
  });

  it('forwards non-edit tools to the ui even in auto mode', () => {
    const { session, events } = makeSession({ mode: 'auto' });
    session._onPermission(
      { requestId: 'r2', toolName: 'Bash', title: 'Bash', summary: 'rm x', options: [{ optionId: 'approve_once' }] },
      () => {}
    );
    expect(events.filter((e) => e.type === 'permission')).toHaveLength(1);
    expect(session.hasPendingPermissions()).toBe(true);
  });

  it('forwards everything to the ui in approval mode', () => {
    const { session, events } = makeSession({ mode: 'approval' });
    session._onPermission(
      { requestId: 'r3', toolName: 'Edit', title: 'Edit', summary: 'a.txt', options: [] },
      () => {}
    );
    expect(events.filter((e) => e.type === 'permission')).toHaveLength(1);
  });

  it('answers pending permissions from the renderer for kimi', () => {
    const { session } = makeSession({ providerId: 'kimi' });
    const decisions = [];
    session._onPermission(
      { requestId: 'r4', toolName: 'Bash', title: 'Bash', summary: 'ls', options: [{ optionId: 'approve_once' }] },
      (resolution) => decisions.push(resolution)
    );
    const ok = session.respondPermission('r4', { optionId: 'approve_once' });
    expect(ok).toBe(true);
    expect(decisions).toEqual([{ optionId: 'approve_once' }]);
    expect(session.hasPendingPermissions()).toBe(false);
  });

  it('translates renderer option ids to claude approve/deny', () => {
    const { session } = makeSession({ providerId: 'claude' });
    const decisions = [];
    session._onPermission(
      { requestId: 'r5', toolName: 'Write', title: 'Write', summary: '/a', options: [] },
      (resolution) => decisions.push(resolution)
    );
    session.respondPermission('r5', { optionId: 'approve_once' });
    session._onPermission(
      { requestId: 'r6', toolName: 'Write', title: 'Write', summary: '/b', options: [] },
      (resolution) => decisions.push(resolution)
    );
    session.respondPermission('r6', { optionId: 'reject' });
    expect(decisions).toEqual([{ approved: true, message: undefined }, { approved: false, message: undefined }]);
  });

  it('marks claude for respawn when the mode changes', () => {
    const { session } = makeSession({ providerId: 'claude', mode: 'approval' });
    session.setMode('auto');
    expect(session.mode).toBe('auto');
    expect(session.needsRespawn).toBe(true);
  });

  it('cleans up pending permissions when the turn ends', async () => {
    const { session, events } = makeSession({ providerId: 'kimi' });
    session.transport = {
      start: jest.fn().mockResolvedValue(undefined),
      sendMessage: jest.fn().mockResolvedValue({ stopReason: 'end_turn' }),
      setMode: jest.fn(),
      stop: jest.fn(),
      dispose: jest.fn()
    };
    const decisions = [];
    const sendPromise = session.send('hi');
    session._onPermission(
      { requestId: 'r7', toolName: 'Bash', title: 'Bash', summary: 'ls', options: [{ optionId: 'reject' }] },
      (resolution) => decisions.push(resolution)
    );
    await sendPromise;
    expect(decisions).toEqual([{ optionId: 'reject', auto: true }]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'permission_resolved', requestId: 'r7', auto: true })
    );
    expect(session.hasPendingPermissions()).toBe(false);
  });

  it('drops permission entries answered after the turn ended', () => {
    const { session } = makeSession({ providerId: 'kimi' });
    expect(session.respondPermission('missing', { optionId: 'approve_once' })).toBe(false);
  });

  it('switches kimi models natively and exposes the model list', async () => {
    const { session } = makeSession({ providerId: 'kimi', model: 'kimi-code/k3' });
    const calls = [];
    session.transport = {
      models: [{ value: 'kimi-code/k3', name: 'K3' }],
      setModel: jest.fn((id) => {
        calls.push(id);
        return Promise.resolve(true);
      })
    };
    await expect(session.setModel('kimi-code/k3-256k')).resolves.toBe(true);
    expect(calls).toEqual(['kimi-code/k3-256k']);
    expect(session.model).toBe('kimi-code/k3-256k');
    expect(session.needsRespawn).toBe(false);
    expect(session.getModels()).toEqual([{ value: 'kimi-code/k3', name: 'K3' }]);
  });

  it('routes antigravity to the acp transport and auto-approves edits in auto mode', async () => {
    const { KimiAcpTransport } = require('./kimi-acp');
    const { session } = makeSession({ providerId: 'antigravity', mode: 'auto' });
    session.transport = session._createTransport();
    expect(session.transport).toBeInstanceOf(KimiAcpTransport);

    const events = [];
    session.emit = (evt) => events.push(evt);
    const decisions = [];
    session._onPermission(
      { requestId: 'a1', toolName: 'write_file', title: 'File x.txt', summary: '/tmp/x.txt', options: [] },
      (resolution) => decisions.push(resolution)
    );
    expect(decisions).toEqual([{ optionId: 'approve_once', auto: true }]);
    session.dispose();
  });

  it('marks claude for respawn when the model changes', async () => {
    const { session } = makeSession({ providerId: 'claude' });
    session.transport = { setModel: jest.fn().mockResolvedValue(true) };
    await session.setModel('sonnet');
    expect(session.model).toBe('sonnet');
    expect(session.needsRespawn).toBe(true);
  });
});
