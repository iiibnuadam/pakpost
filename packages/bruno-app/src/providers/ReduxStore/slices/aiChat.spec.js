jest.mock('nanoid', () => ({
  customAlphabet: () => () => `id-${Math.random().toString(36).slice(2, 10)}`
}));

import reducer, {
  aiChatHistoryLoaded,
  aiChatMessageAdded,
  aiChatToolUpserted,
  aiChatPermissionAdded,
  aiChatPermissionResolved,
  aiChatModeSet,
  aiChatModelSet,
  aiChatHistoryCleared
} from './aiChat';

const WS = '/ws';

const initialWorkspaceState = () => {
  let state = reducer(undefined, aiChatMessageAdded({
    workspacePath: WS,
    message: { id: 'u1', role: 'user', text: 'hi', ts: 1 }
  }));
  return state;
};

describe('aiChat slice', () => {
  it('upserts tool entries by toolCallId and keeps fields on partial updates', () => {
    let state = initialWorkspaceState();
    state = reducer(state, aiChatToolUpserted({
      workspacePath: WS,
      tool: { toolCallId: 't1', toolName: 'Bash', title: 'Bash', status: 'running', rawInput: '{"command":"ls"}' }
    }));
    state = reducer(state, aiChatToolUpserted({
      workspacePath: WS,
      tool: { toolCallId: 't1', status: 'completed', rawOutput: 'out' }
    }));

    const session = state.byWorkspace[WS].sessions[0];
    const tools = session.messages.filter((m) => m.role === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolCallId: 't1',
      toolName: 'Bash',
      rawInput: '{"command":"ls"}',
      status: 'completed',
      rawOutput: 'out'
    });
  });

  it('tracks permission entries from pending to resolved', () => {
    let state = initialWorkspaceState();
    state = reducer(state, aiChatPermissionAdded({
      workspacePath: WS,
      permission: { requestId: 'r1', toolName: 'Bash', title: 'Bash', summary: 'ls', options: [{ optionId: 'approve_once' }] }
    }));
    state = reducer(state, aiChatPermissionResolved({
      workspacePath: WS,
      requestId: 'r1',
      outcome: 'approve_once',
      auto: false
    }));

    const session = state.byWorkspace[WS].sessions[0];
    const permissions = session.messages.filter((m) => m.role === 'permission');
    expect(permissions).toHaveLength(1);
    expect(permissions[0]).toMatchObject({ status: 'resolved', outcome: 'approve_once', auto: false });
  });

  it('stores the permission mode per workspace', () => {
    let state = reducer(undefined, aiChatModeSet({ workspacePath: WS, mode: 'auto' }));
    expect(state.byWorkspace[WS].mode).toBe('auto');
    state = reducer(state, aiChatModeSet({ workspacePath: WS, mode: 'nonsense' }));
    expect(state.byWorkspace[WS].mode).toBe('approval');
  });

  it('stores the model override per workspace', () => {
    let state = reducer(undefined, aiChatModelSet({ workspacePath: WS, model: 'sonnet' }));
    expect(state.byWorkspace[WS].model).toBe('sonnet');
    state = reducer(state, aiChatModelSet({ workspacePath: WS, model: '' }));
    expect(state.byWorkspace[WS].model).toBe('');
    state = reducer(state, aiChatModelSet({ workspacePath: WS, model: undefined }));
    expect(state.byWorkspace[WS].model).toBe('');
  });

  it('drops pending permissions and running tools when history loads', () => {
    const state = reducer(undefined, aiChatHistoryLoaded({
      byWorkspace: {
        [WS]: {
          activeSessionId: 's1',
          mode: 'auto',
          sessions: [
            {
              id: 's1',
              title: 't',
              createdAt: 1,
              updatedAt: 1,
              cliSessionId: null,
              messages: [
                { id: '1', role: 'user', text: 'hi', ts: 1 },
                { id: '2', role: 'assistant', text: '', streaming: true, ts: 2 },
                { id: '3', role: 'permission', requestId: 'r1', status: 'pending', ts: 3 },
                { id: '4', role: 'tool', toolCallId: 't1', status: 'running', ts: 4 },
                { id: '5', role: 'permission', requestId: 'r2', status: 'resolved', outcome: 'approve_once', ts: 5 }
              ]
            }
          ]
        }
      }
    }));

    const workspace = state.byWorkspace[WS];
    expect(workspace.mode).toBe('auto');
    const texts = workspace.sessions[0].messages.map((m) => m.role);
    expect(texts).toEqual(['user', 'permission']);
  });

  it('clears the whole workspace including the stored mode', () => {
    let state = reducer(undefined, aiChatModeSet({ workspacePath: WS, mode: 'auto' }));
    state = reducer(state, aiChatHistoryCleared({ workspacePath: WS }));
    expect(state.byWorkspace[WS]).toEqual({ sessions: [], activeSessionId: null, pending: false });
  });
});
