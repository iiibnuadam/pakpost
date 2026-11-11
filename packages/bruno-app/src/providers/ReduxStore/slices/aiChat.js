import { createSlice } from '@reduxjs/toolkit';
import { uuid } from 'utils/common';
import {
  getAiCliStatus,
  aiCliChatSend,
  aiChatSessionSend,
  aiChatPermissionRespond,
  aiChatSessionDispose,
  aiChatSessionSetMode,
  aiChatSessionSetModel
} from 'utils/git-ai';

const MAX_MESSAGES_PER_SESSION = 200;
const MAX_SESSIONS_PER_WORKSPACE = 30;

const initialState = {
  isOpen: false,
  loaded: false,
  byWorkspace: {}
};

const makeSession = (title = '') => ({
  id: uuid(),
  title,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  messages: [],
  cliSessionId: null
});

const ensureWorkspace = (state, workspacePath) => {
  const key = workspacePath || '_default';
  if (!state.byWorkspace[key]) {
    state.byWorkspace[key] = { sessions: [], activeSessionId: null, pending: false };
  }
  return state.byWorkspace[key];
};

const ensureActiveSession = (state, workspacePath) => {
  const workspace = ensureWorkspace(state, workspacePath);
  if (!workspace.activeSessionId || !workspace.sessions.find((s) => s.id === workspace.activeSessionId)) {
    const session = makeSession();
    workspace.sessions.unshift(session);
    workspace.activeSessionId = session.id;
    if (workspace.sessions.length > MAX_SESSIONS_PER_WORKSPACE) {
      workspace.sessions = workspace.sessions.slice(0, MAX_SESSIONS_PER_WORKSPACE);
    }
  }
  return workspace.sessions.find((s) => s.id === workspace.activeSessionId);
};

const findActiveSession = (state, workspacePath) => {
  const workspace = ensureWorkspace(state, workspacePath);
  return workspace.sessions.find((s) => s.id === workspace.activeSessionId) || null;
};

const titleFromMessage = (text) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return 'New chat';
  }
  return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
};

export const aiChatSlice = createSlice({
  name: 'aiChat',
  initialState,
  reducers: {
    toggleAiChatPanel: (state) => {
      state.isOpen = !state.isOpen;
    },
    setAiChatOpen: (state, action) => {
      state.isOpen = Boolean(action.payload);
    },
    aiChatHistoryLoaded: (state, action) => {
      const incoming = action.payload?.byWorkspace;
      if (incoming && typeof incoming === 'object') {
        // Buang pesan yang tersimpan di tengah streaming (assistant tanpa isi),
        // permission yang tak pernah terjawab, dan tool yang masih running.
        for (const workspace of Object.values(incoming)) {
          if (!Array.isArray(workspace?.sessions)) {
            continue;
          }
          for (const session of workspace.sessions) {
            session.messages = (session.messages || []).filter((m) => {
              if (m?.role === 'permission' && m?.status === 'pending') {
                return false;
              }
              if (m?.role === 'tool' && m?.status === 'running') {
                return false;
              }
              return !(m?.streaming && m?.role === 'assistant' && !m?.text);
            });
            for (const m of session.messages) {
              if (m) {
                m.streaming = false;
              }
            }
          }
          if (!workspace.sessions.find((s) => s.id === workspace.activeSessionId)) {
            workspace.activeSessionId = workspace.sessions[0]?.id || null;
          }
        }
        state.byWorkspace = incoming;
      }
      state.loaded = true;
    },
    aiChatSessionSwitched: (state, action) => {
      const { workspacePath, sessionId } = action.payload;
      const workspace = ensureWorkspace(state, workspacePath);
      if (workspace.sessions.find((s) => s.id === sessionId)) {
        workspace.activeSessionId = sessionId;
      }
    },
    aiChatNewSession: (state, action) => {
      const { workspacePath, title } = action.payload;
      const workspace = ensureWorkspace(state, workspacePath);
      const session = makeSession(title || '');
      workspace.sessions.unshift(session);
      workspace.activeSessionId = session.id;
      if (workspace.sessions.length > MAX_SESSIONS_PER_WORKSPACE) {
        workspace.sessions = workspace.sessions.slice(0, MAX_SESSIONS_PER_WORKSPACE);
      }
    },
    aiChatSessionDeleted: (state, action) => {
      const { workspacePath, sessionId } = action.payload;
      const workspace = ensureWorkspace(state, workspacePath);
      workspace.sessions = workspace.sessions.filter((s) => s.id !== sessionId);
      if (workspace.activeSessionId === sessionId) {
        workspace.activeSessionId = workspace.sessions[0]?.id || null;
      }
    },
    aiChatHistoryCleared: (state, action) => {
      const { workspacePath } = action.payload;
      const key = workspacePath || '_default';
      state.byWorkspace[key] = { sessions: [], activeSessionId: null, pending: false };
    },
    aiChatMessageAdded: (state, action) => {
      const { workspacePath, message } = action.payload;
      const session = ensureActiveSession(state, workspacePath);
      session.messages.push(message);
      session.updatedAt = Date.now();
      if (!session.title && message.role === 'user') {
        session.title = titleFromMessage(message.text);
      }
      if (session.messages.length > MAX_MESSAGES_PER_SESSION) {
        session.messages = session.messages.slice(-MAX_MESSAGES_PER_SESSION);
      }
    },
    aiChatMessageUpdated: (state, action) => {
      const { workspacePath, messageId, updates } = action.payload;
      const session = ensureActiveSession(state, workspacePath);
      const message = session.messages.find((m) => m.id === messageId);
      if (message && updates && typeof updates === 'object') {
        Object.assign(message, updates);
        session.updatedAt = Date.now();
      }
    },
    aiChatToolUpserted: (state, action) => {
      const { workspacePath, tool } = action.payload;
      const session = ensureActiveSession(state, workspacePath);
      const cleanTool = Object.fromEntries(Object.entries(tool || {}).filter(([, v]) => v !== undefined));
      const existing = session.messages.find((m) => m.role === 'tool' && m.toolCallId === cleanTool.toolCallId);
      if (existing) {
        Object.assign(existing, cleanTool);
      } else {
        session.messages.push({
          id: uuid(),
          role: 'tool',
          status: 'running',
          rawInput: '',
          rawOutput: '',
          ts: Date.now(),
          ...cleanTool
        });
      }
      session.updatedAt = Date.now();
    },
    aiChatPermissionAdded: (state, action) => {
      const { workspacePath, permission } = action.payload;
      const session = ensureActiveSession(state, workspacePath);
      session.messages.push({
        id: uuid(),
        role: 'permission',
        status: 'pending',
        outcome: null,
        auto: false,
        ts: Date.now(),
        ...permission
      });
      session.updatedAt = Date.now();
    },
    aiChatPermissionResolved: (state, action) => {
      const { workspacePath, requestId, outcome, auto } = action.payload;
      const session = findActiveSession(state, workspacePath);
      const message = session?.messages.find((m) => m.role === 'permission' && m.requestId === requestId);
      if (message) {
        message.status = 'resolved';
        message.outcome = outcome;
        message.auto = Boolean(auto);
        session.updatedAt = Date.now();
      }
    },
    aiChatSetPending: (state, action) => {
      const { workspacePath, pending } = action.payload;
      ensureWorkspace(state, workspacePath).pending = Boolean(pending);
    },
    aiChatSetSessionId: (state, action) => {
      const { workspacePath, cliSessionId } = action.payload;
      if (cliSessionId) {
        const session = ensureActiveSession(state, workspacePath);
        session.cliSessionId = cliSessionId;
      }
    },
    aiChatModeSet: (state, action) => {
      const { workspacePath, mode } = action.payload;
      ensureWorkspace(state, workspacePath).mode = mode === 'auto' ? 'auto' : 'approval';
    },
    aiChatModelSet: (state, action) => {
      const { workspacePath, model } = action.payload;
      ensureWorkspace(state, workspacePath).model = typeof model === 'string' ? model : '';
    }
  }
});

export const {
  toggleAiChatPanel,
  setAiChatOpen,
  aiChatHistoryLoaded,
  aiChatSessionSwitched,
  aiChatNewSession,
  aiChatSessionDeleted,
  aiChatHistoryCleared,
  aiChatMessageAdded,
  aiChatMessageUpdated,
  aiChatToolUpserted,
  aiChatPermissionAdded,
  aiChatPermissionResolved,
  aiChatSetPending,
  aiChatSetSessionId,
  aiChatModeSet,
  aiChatModelSet
} = aiChatSlice.actions;

// --- Run registry untuk tombol Stop ---
const activeRuns = new Map(); // workspaceKey -> stop()        (one-shot custom provider)
const stoppingRuns = new Set(); // workspaceKey
const activeInteractiveRuns = new Map(); // workspaceKey -> { chatSessionId, stop() }
const stoppingInteractive = new Set(); // workspaceKey

export const stopAiChatRun = (workspacePath) => {
  const key = workspacePath || '_default';
  const stop = activeRuns.get(key);
  if (stop) {
    stoppingRuns.add(key);
    stop();
  }
  const interactive = activeInteractiveRuns.get(key);
  if (interactive) {
    stoppingInteractive.add(key);
    interactive.stop();
  }
};

// Dipanggil saat sesi chat dihapus / dibuang — bunuh proses CLI-nya di main.
export const disposeAiChatSession = ({ workspacePath, chatSessionId }) => {
  if (!chatSessionId) {
    return;
  }
  aiChatSessionDispose({ workspacePath, chatSessionId });
};

export const setAiChatMode = ({ workspacePath, mode }) => (dispatch, getState) => {
  const key = workspacePath || '_default';
  const next = mode === 'auto' ? 'auto' : 'approval';
  dispatch(aiChatModeSet({ workspacePath, mode: next }));
  const state = getState().aiChat.byWorkspace[key];
  if (state?.activeSessionId) {
    aiChatSessionSetMode({ workspacePath, chatSessionId: state.activeSessionId, mode: next });
  }
};

export const setAiChatModel = ({ workspacePath, model }) => (dispatch, getState) => {
  const key = workspacePath || '_default';
  const next = typeof model === 'string' ? model : '';
  dispatch(aiChatModelSet({ workspacePath, model: next }));
  const state = getState().aiChat.byWorkspace[key];
  if (state?.activeSessionId) {
    aiChatSessionSetModel({ workspacePath, chatSessionId: state.activeSessionId, modelId: next });
  }
};

export const respondAiChatPermission = ({ workspacePath, chatSessionId, requestId, optionId }) => () => {
  aiChatPermissionRespond({ workspacePath, chatSessionId, requestId, optionId });
};

const getPrefMode = (getState) => {
  const pref = getState()?.app?.preferences?.ai?.cliResolver?.permissionMode;
  return pref === 'auto' ? 'auto' : 'approval';
};

const getPrefModel = (getState, providerId) => {
  const pref = getState()?.app?.preferences?.ai?.cliResolver?.[providerId]?.model;
  return typeof pref === 'string' ? pref : '';
};

// Custom provider tidak punya flag resume — history disisipkan ke prompt.
const buildCustomPrompt = (messages, text) => {
  const history = messages
    .filter((m) => m.role === 'user' || m.role === 'assistant')
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.text}`)
    .join('\n');
  return history ? `${history}\nUser: ${text}\nAssistant:` : text;
};

/**
 * Kirim pesan chat ke CLI agent. Provider interaktif (claude/kimi) jalan di
 * sesi persisten dengan permission bridge; provider lain tetap one-shot.
 * Bisa dipanggil dari komponen manapun; streaming delta tetap masuk Redux.
 */
export const sendAiChatMessage = ({ workspacePath, text, newSessionTitle }) => async (dispatch, getState) => {
  const key = workspacePath || '_default';
  const body = String(text || '').trim();
  if (!body) {
    return;
  }

  const workspace = getState().aiChat.byWorkspace[key];
  if (workspace?.pending) {
    return;
  }

  if (newSessionTitle) {
    dispatch(aiChatNewSession({ workspacePath, title: newSessionTitle }));
  }

  const current = getState().aiChat.byWorkspace[key];
  const session = current?.sessions?.find((s) => s.id === current.activeSessionId);
  const cliSessionId = session?.cliSessionId || null;
  const chatSessionId = current?.activeSessionId || null;
  const prevMessages = session?.messages || [];

  let status = null;
  try {
    status = await getAiCliStatus();
  } catch (err) {
    status = null;
  }
  const isInteractive = Boolean(status?.interactive) && Boolean(status?.found);
  const isCustom = status?.provider?.id === 'custom';

  dispatch(
    aiChatMessageAdded({ workspacePath, message: { id: uuid(), role: 'user', text: body, ts: Date.now() } })
  );
  dispatch(aiChatSetPending({ workspacePath, pending: true }));

  if (isInteractive && chatSessionId) {
    return runInteractiveTurn({
      dispatch,
      workspacePath,
      key,
      chatSessionId,
      cliSessionId,
      body,
      mode: current?.mode || getPrefMode(getState),
      model: typeof current?.model === 'string' ? current.model : getPrefModel(getState, status?.provider?.id)
    });
  }

  return runOneShotTurn({
    dispatch,
    workspacePath,
    key,
    body,
    cliSessionId,
    prevMessages,
    isCustom,
    isInteractive
  });
};

const runInteractiveTurn = ({ dispatch, workspacePath, key, chatSessionId, cliSessionId, body, mode, model }) => {
  let assistantId = null;
  let accumulated = '';

  const ensureAssistantSegment = () => {
    if (assistantId) {
      return assistantId;
    }
    assistantId = uuid();
    dispatch(
      aiChatMessageAdded({
        workspacePath,
        message: { id: assistantId, role: 'assistant', text: '', streaming: true, ts: Date.now() }
      })
    );
    return assistantId;
  };

  const closeAssistantSegment = (updates = {}) => {
    if (!assistantId) {
      return;
    }
    dispatch(aiChatMessageUpdated({ workspacePath, messageId: assistantId, updates: { streaming: false, ...updates } }));
    assistantId = null;
  };

  const { done, stop } = aiChatSessionSend({
    workspacePath,
    chatSessionId,
    text: body,
    cliSessionId,
    mode,
    model,
    onEvent: (evt) => {
      switch (evt.type) {
        case 'delta': {
          accumulated += evt.text || '';
          ensureAssistantSegment();
          dispatch(aiChatMessageUpdated({ workspacePath, messageId: assistantId, updates: { text: accumulated } }));
          break;
        }
        case 'tool_call': {
          assistantId = null;
          dispatch(
            aiChatToolUpserted({
              workspacePath,
              tool: {
                toolCallId: evt.toolCallId,
                toolName: evt.toolName,
                title: evt.title || evt.toolName,
                status: 'running',
                rawInput: evt.rawInput || ''
              }
            })
          );
          break;
        }
        case 'tool_update': {
          dispatch(
            aiChatToolUpserted({
              workspacePath,
              tool: {
                toolCallId: evt.toolCallId,
                toolName: evt.toolName || undefined,
                title: evt.title || undefined,
                status: evt.status === 'completed' ? 'completed' : evt.status === 'error' ? 'error' : 'running',
                rawInput: evt.rawInput || undefined,
                rawOutput: evt.rawOutput || undefined
              }
            })
          );
          break;
        }
        case 'permission': {
          assistantId = null;
          dispatch(
            aiChatPermissionAdded({
              workspacePath,
              permission: {
                requestId: evt.requestId,
                toolCallId: evt.toolCallId,
                toolName: evt.toolName,
                title: evt.title,
                summary: evt.summary,
                options: evt.options || []
              }
            })
          );
          break;
        }
        case 'permission_resolved': {
          dispatch(
            aiChatPermissionResolved({
              workspacePath,
              requestId: evt.requestId,
              outcome: evt.outcome,
              auto: evt.auto
            })
          );
          break;
        }
        case 'session': {
          dispatch(aiChatSetSessionId({ workspacePath, cliSessionId: evt.sessionId }));
          break;
        }
        case 'turn_end': {
          closeAssistantSegment();
          break;
        }
        case 'error': {
          dispatch(
            aiChatMessageAdded({
              workspacePath,
              message: { id: uuid(), role: 'error', text: evt.message || 'The AI CLI failed.', ts: Date.now() }
            })
          );
          break;
        }
        default:
          break;
      }
    }
  });

  activeInteractiveRuns.set(key, { chatSessionId, stop });

  return done
    .then(({ sessionId }) => {
      closeAssistantSegment();
      if (sessionId) {
        dispatch(aiChatSetSessionId({ workspacePath, cliSessionId: sessionId }));
      }
    })
    .catch((err) => {
      const stopped = stoppingInteractive.has(key);
      closeAssistantSegment(stopped ? { text: accumulated || '(Stopped)' } : {});
      if (!stopped) {
        dispatch(
          aiChatMessageAdded({
            workspacePath,
            message: { id: uuid(), role: 'error', text: err?.message || 'The AI CLI failed. Try again.', ts: Date.now() }
          })
        );
      }
    })
    .finally(() => {
      stoppingInteractive.delete(key);
      activeInteractiveRuns.delete(key);
      dispatch(aiChatSetPending({ workspacePath, pending: false }));
    });
};

const runOneShotTurn = ({ dispatch, workspacePath, key, body, cliSessionId, prevMessages, isCustom, isInteractive }) => {
  const prompt = isCustom ? buildCustomPrompt(prevMessages, body) : body;

  const assistantId = uuid();
  dispatch(
    aiChatMessageAdded({
      workspacePath,
      message: { id: assistantId, role: 'assistant', text: '', streaming: true, ts: Date.now() }
    })
  );

  let accumulated = '';
  const { done, stop } = aiCliChatSend({
    workspacePath,
    prompt,
    cliSessionId,
    onEvent: (evt) => {
      if (evt.type === 'delta' && evt.text) {
        accumulated += evt.text;
        dispatch(
          aiChatMessageUpdated({ workspacePath, messageId: assistantId, updates: { text: accumulated } })
        );
      } else if (evt.type === 'session' && evt.sessionId) {
        dispatch(aiChatSetSessionId({ workspacePath, cliSessionId: evt.sessionId }));
      }
    }
  });
  activeRuns.set(key, stop);

  return done
    .then(({ text: reply, sessionId }) => {
      dispatch(
        aiChatMessageUpdated({
          workspacePath,
          messageId: assistantId,
          updates: { text: reply || accumulated, streaming: false }
        })
      );
      if (sessionId) {
        dispatch(aiChatSetSessionId({ workspacePath, cliSessionId: sessionId }));
      }
    })
    .catch((err) => {
      const stopped = stoppingRuns.has(key);
      dispatch(
        aiChatMessageUpdated({
          workspacePath,
          messageId: assistantId,
          updates: stopped
            ? { text: accumulated || '(Stopped)', streaming: false }
            : { role: 'error', text: err?.message || 'The AI CLI failed. Try again.', streaming: false }
        })
      );
    })
    .finally(() => {
      stoppingRuns.delete(key);
      activeRuns.delete(key);
      dispatch(aiChatSetPending({ workspacePath, pending: false }));
    });
};

export default aiChatSlice.reducer;
