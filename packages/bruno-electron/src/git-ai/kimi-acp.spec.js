const {
  KimiAcpTransport,
  isEditLikeTool,
  summarizeToolInput
} = require('./kimi-acp');

const makeTransport = (overrides = {}) => {
  const events = [];
  const transport = new KimiAcpTransport({
    binaryPath: 'kimi',
    workspacePath: '/tmp',
    onEvent: (evt) => events.push(evt),
    ...overrides
  });
  return { transport, events };
};

describe('git-ai/kimi-acp', () => {
  describe('helpers', () => {
    it('classifies edit-like tools for auto-edits mode', () => {
      expect(isEditLikeTool('Edit')).toBe(true);
      expect(isEditLikeTool('Write')).toBe(true);
      expect(isEditLikeTool('NotebookEdit')).toBe(true);
      expect(isEditLikeTool('Bash')).toBe(false);
    });

    it('summarizes tool input with command first', () => {
      expect(summarizeToolInput({ command: 'npm test' })).toBe('npm test');
      expect(summarizeToolInput({ file_path: '/tmp/a.txt' })).toBe('/tmp/a.txt');
      expect(summarizeToolInput({ other: 'x' })).toBe('{"other":"x"}');
    });

    it('summarizes antigravity-style input (CommandLine / Path)', () => {
      expect(summarizeToolInput({ CommandLine: 'npm test' })).toBe('npm test');
      expect(summarizeToolInput({ Path: '/tmp/a.txt', Content: 'hi' })).toBe('/tmp/a.txt');
    });
  });

  describe('session/update mapping', () => {
    it('maps agent_message_chunk to delta', () => {
      const { transport, events } = makeTransport();
      transport._handleUpdate({
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }
      });
      expect(events).toEqual([{ type: 'delta', text: 'hi' }]);
    });

    it('maps tool_call then tool_call_update completion', () => {
      const { transport, events } = makeTransport();
      transport._handleUpdate({
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 'Bash',
          kind: 'execute',
          content: []
        }
      });
      transport._handleUpdate({
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 't1',
          title: 'Running: echo hi',
          status: 'completed',
          rawInput: { command: 'echo hi' },
          rawOutput: 'hi\n'
        }
      });
      expect(events[0]).toMatchObject({ type: 'tool_call', toolCallId: 't1', toolName: 'Bash' });
      expect(events[1]).toMatchObject({
        type: 'tool_update',
        toolCallId: 't1',
        status: 'completed',
        rawOutput: 'hi\n'
      });
    });
  });

  describe('permission request', () => {
    it('emits tool_call + permission and answers the rpc after decide', () => {
      const { transport, events } = makeTransport();
      const written = [];
      transport.child = { stdin: { write: (line) => written.push(line) } };
      let captured;
      transport.onPermission = (desc, decide) => {
        captured = desc;
        decide({ optionId: 'approve_once' });
      };

      transport._handlePermissionRequest(7, {
        sessionId: 's1',
        options: [
          { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' }
        ],
        toolCall: { toolCallId: 't9', title: 'Bash', rawInput: { command: 'echo hi' } }
      });

      expect(captured).toMatchObject({ toolName: 'Bash', summary: 'echo hi' });
      // Event `permission` dipancarkan InteractiveSession (bukan transport);
      // transport mengirim tool_call + permission_resolved.
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'tool_call', toolCallId: 't9', toolName: 'Bash' })
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'permission_resolved', outcome: 'approve_once' })
      );
      const response = JSON.parse(written[0].trim());
      expect(response).toEqual({
        jsonrpc: '2.0',
        id: 7,
        result: { outcome: { type: 'selected', optionId: 'approve_once' } }
      });
    });

    it('falls back to the first option when the chosen optionId is unknown', () => {
      const { transport } = makeTransport();
      const written = [];
      transport.child = { stdin: { write: (line) => written.push(line) } };
      transport.onPermission = (desc, decide) => decide({ optionId: 'nope' });

      transport._handlePermissionRequest(3, {
        options: [{ optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
        toolCall: { toolCallId: 't1', title: 'Bash', rawInput: { command: 'ls' } }
      });

      const response = JSON.parse(written[0].trim());
      expect(response.result.outcome.optionId).toBe('reject');
    });
  });

  describe('rpc pending map', () => {
    it('resolves pending rpc calls on response and rejects them on dispose', async () => {
      const { transport } = makeTransport();
      transport.child = { stdin: { write: () => {} } };
      transport.alive = true;

      const pendingPromise = transport._sendRpc('session/prompt', { sessionId: 's1', prompt: [] });
      transport._handleMessage({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } });
      await expect(pendingPromise).resolves.toEqual({ stopReason: 'end_turn' });

      const disposedPromise = transport._sendRpc('session/prompt', { sessionId: 's1', prompt: [] });
      transport.dispose();
      await expect(disposedPromise).rejects.toThrow('disposed');
    });
  });

  describe('model switching', () => {
    it('collects model options from session/new configOptions', () => {
      const { transport } = makeTransport();
      transport._applySessionNew({
        sessionId: 's1',
        configOptions: [
          {
            id: 'model',
            options: [
              { value: 'kimi-code/k3', name: 'K3' },
              { value: 'kimi-code/k3-256k' }
            ]
          }
        ]
      });
      expect(transport.sessionId).toBe('s1');
      expect(transport.models).toEqual([
        { value: 'kimi-code/k3', name: 'K3' },
        { value: 'kimi-code/k3-256k', name: 'kimi-code/k3-256k' }
      ]);
    });

    it('prefers antigravity availableModels with effort variants', () => {
      const { transport } = makeTransport();
      transport._applySessionNew({
        sessionId: 's2',
        models: {
          availableModels: [
            { modelId: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
            { modelId: 'gemini-4-argon-low' }
          ]
        }
      });
      expect(transport.models).toEqual([
        { value: 'gemini-4-argon-high', name: 'Gemini 4 Argon (High)' },
        { value: 'gemini-4-argon-low', name: 'gemini-4-argon-low' }
      ]);
    });

    it('prefers name over title for the permission tool name (antigravity)', () => {
      const { transport } = makeTransport();
      const written = [];
      transport.child = { stdin: { write: (line) => written.push(line) } };
      let captured;
      transport.onPermission = (desc, decide) => {
        captured = desc;
        decide({ optionId: 'allow' });
      };
      transport._handlePermissionRequest(9, {
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ],
        toolCall: {
          toolCallId: 'c1',
          name: 'write_file',
          title: 'File x.txt',
          kind: 'edit',
          rawInput: { Path: '/tmp/x.txt', Content: 'hi' }
        }
      });
      expect(captured.toolName).toBe('write_file');
      expect(captured.summary).toBe('/tmp/x.txt');
      const response = JSON.parse(written[written.length - 1].trim());
      expect(response.result.outcome.optionId).toBe('allow');
    });

    it('maps antigravity tool_call with name + args', () => {
      const { transport, events } = makeTransport();
      transport._handleUpdate({
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c9',
          name: 'run_command',
          args: { CommandLine: 'ls' },
          status: 'in_progress',
          kind: 'command'
        }
      });
      expect(events[0]).toMatchObject({
        type: 'tool_call',
        toolCallId: 'c9',
        toolName: 'run_command',
        rawInput: '{"CommandLine":"ls"}'
      });
    });

    it('sends session/set_model with modelId', async () => {
      const { transport } = makeTransport();
      transport.sessionId = 's1';
      const calls = [];
      transport._sendRpc = jest.fn((method, params) => {
        calls.push([method, params]);
        return Promise.resolve({});
      });
      await expect(transport.setModel('kimi-code/k3')).resolves.toBe(true);
      expect(calls).toEqual([['session/set_model', { sessionId: 's1', modelId: 'kimi-code/k3' }]]);
    });

    it('returns false when set_model fails', async () => {
      const { transport } = makeTransport();
      transport.sessionId = 's1';
      transport._sendRpc = jest.fn(() => Promise.reject(new Error('nope')));
      await expect(transport.setModel('x')).resolves.toBe(false);
    });
  });
});
