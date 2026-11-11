const {
  ClaudeStreamJsonTransport,
  summarizeToolInput
} = require('./claude-stream-json');

const makeTransport = (overrides = {}) => {
  const events = [];
  const transport = new ClaudeStreamJsonTransport({
    binaryPath: 'claude',
    workspacePath: '/tmp',
    onEvent: (evt) => events.push(evt),
    ...overrides
  });
  return { transport, events };
};

describe('git-ai/claude-stream-json', () => {
  it('builds approval args with the permission bridge', () => {
    const { transport } = makeTransport({ mode: 'approval' });
    const args = transport._buildArgs({ mcpServers: {} });
    expect(args).toContain('--permission-mode');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('manual');
    expect(args).toContain('--permission-prompt-tool');
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__bruno__bruno_permission');
    expect(args).toContain('--input-format');
    expect(args).toContain('stream-json');
  });

  it('maps auto mode to acceptEdits', () => {
    const { transport } = makeTransport({ mode: 'auto' });
    const args = transport._buildArgs({ mcpServers: {} });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
  });

  it('resumes an existing cli session', () => {
    const { transport } = makeTransport({ cliSessionId: 'sid-1', mode: 'approval' });
    const args = transport._buildArgs({ mcpServers: {} });
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe('sid-1');
  });

  it('parses init, assistant text, tool_use, tool_result, and turn end', () => {
    const { transport, events } = makeTransport();
    transport._handleStdoutLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));
    transport._handleStdoutLine(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Let me help.' }] }
      })
    );
    transport._handleStdoutLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }]
        }
      })
    );
    transport._handleStdoutLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file.txt', is_error: false }] }
      })
    );
    transport._handleStdoutLine(JSON.stringify({ type: 'result', stop_reason: 'end_turn', session_id: 's1' }));

    expect(events).toContainEqual({ type: 'session', sessionId: 's1' });
    expect(events).toContainEqual({ type: 'delta', text: 'Let me help.' });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_call', toolCallId: 'tu1', toolName: 'Bash' })
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool_update', toolCallId: 'tu1', status: 'completed', rawOutput: 'file.txt' })
    );
    expect(events).toContainEqual({ type: 'turn_end', stopReason: 'end_turn' });
    expect(transport.sessionId).toBe('s1');
  });

  it('marks failed tool results as error', () => {
    const { transport, events } = makeTransport();
    transport._handleStdoutLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'boom', is_error: true }]
        }
      })
    );
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_update', status: 'error' }));
  });

  it('routes permission decisions through the mcp socket', () => {
    const { transport, events } = makeTransport();
    const written = [];
    transport.mcpSocket = { write: (line) => written.push(line) };
    let captured;
    transport.onPermission = (desc, decide) => {
      captured = desc;
      decide({ approved: true });
    };

    transport._handlePermissionMessage({
      type: 'permission',
      requestId: 'perm-1',
      toolName: 'Write',
      input: { file_path: '/tmp/a.txt' },
      toolUseId: 'tu9'
    });

    expect(captured.summary).toBe('/tmp/a.txt');
    expect(captured.options).toEqual([
      { optionId: 'approve_once', name: 'Approve', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
    ]);
    const decision = JSON.parse(written[0].trim());
    expect(decision).toMatchObject({ type: 'decision', requestId: 'perm-1', approved: true });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'permission_resolved', outcome: 'approve_once' })
    );
  });

  it('summarizes command input first', () => {
    expect(summarizeToolInput({ command: 'git status' })).toBe('git status');
    expect(summarizeToolInput({ file_path: '/x' })).toBe('/x');
  });

  it('maps model and effort to spawn flags', () => {
    const { transport } = makeTransport({ mode: 'approval', model: 'sonnet', effort: 'low' });
    const args = transport._buildArgs({ mcpServers: {} });
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet');
    expect(args[args.indexOf('--effort') + 1]).toBe('low');
  });

  it('omits model and effort flags when unset', () => {
    const { transport } = makeTransport({ mode: 'approval' });
    const args = transport._buildArgs({ mcpServers: {} });
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--effort');
  });
});
