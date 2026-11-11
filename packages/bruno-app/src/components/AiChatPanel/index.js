import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { IconWand, IconPlus, IconX, IconSend, IconSquare, IconTrash, IconTrashX, IconCopy } from '@tabler/icons';
import get from 'lodash/get';
import toast from 'react-hot-toast';
import debounce from 'lodash/debounce';
import { useResizablePanel } from 'hooks/useResizablePanel';
import { usePersistedState } from 'hooks/usePersistedState';
import ChatMarkdown from './ChatMarkdown';
import ToolCallEntry from './ToolCallEntry';
import PermissionCard from './PermissionCard';
import { getAiCliStatus, loadAiChatHistory, saveAiChatHistory, aiChatSessionGetModels } from 'utils/git-ai';
import {
  toggleAiChatPanel,
  setAiChatOpen,
  aiChatHistoryLoaded,
  aiChatSessionSwitched,
  aiChatNewSession,
  aiChatSessionDeleted,
  aiChatHistoryCleared,
  sendAiChatMessage,
  stopAiChatRun,
  setAiChatMode,
  setAiChatModel,
  disposeAiChatSession,
  respondAiChatPermission
} from 'providers/ReduxStore/slices/aiChat';
import StyledWrapper from './StyledWrapper';

const EMPTY_MESSAGES = [];

const sessionDisplayTitle = (session) => session?.title || 'New chat';

const copyToClipboard = (text) => {
  navigator.clipboard
    .writeText(text)
    .then(() => toast.success('Copied to clipboard'))
    .catch(() => toast.error('Failed to copy'));
};

const MODE_OPTIONS = [
  { id: 'approval', label: 'Approval' },
  { id: 'auto', label: 'Auto-edits' }
];

const CLAUDE_MODEL_OPTIONS = [
  { value: '', name: 'Default model' },
  { value: 'opus', name: 'Opus' },
  { value: 'sonnet', name: 'Sonnet' },
  { value: 'haiku', name: 'Haiku' },
  { value: 'fable', name: 'Fable' }
];

const AiChatPanel = () => {
  const dispatch = useDispatch();
  const isOpen = useSelector((state) => state.aiChat.isOpen);
  const loaded = useSelector((state) => state.aiChat.loaded);
  const byWorkspace = useSelector((state) => state.aiChat.byWorkspace);
  const prefMode = useSelector((state) =>
    get(state, 'app.preferences.ai.cliResolver.permissionMode', 'approval')
  );
  const prefModel = useSelector((state) =>
    get(
      state,
      `app.preferences.ai.cliResolver.${get(state, 'app.preferences.ai.cliResolver.provider.id', 'claude')}.model`,
      ''
    )
  );
  const workspacePath = useSelector((state) => {
    const { workspaces, activeWorkspaceUid } = state.workspaces || {};
    return workspaces?.find((w) => w.uid === activeWorkspaceUid)?.pathname || null;
  });

  const workspace = useSelector((state) =>
    workspacePath ? state.aiChat.byWorkspace[workspacePath] : null
  );
  const sessions = workspace?.sessions || [];
  const activeSessionId = workspace?.activeSessionId || null;
  const activeSession = sessions.find((s) => s.id === activeSessionId) || null;
  const messages = activeSession?.messages || EMPTY_MESSAGES;
  const pending = Boolean(workspace?.pending);
  const mode = workspace?.mode || (prefMode === 'auto' ? 'auto' : 'approval');

  const hasPendingPermission = useMemo(
    () => messages.some((m) => m.role === 'permission' && m.status === 'pending'),
    [messages]
  );

  const [input, setInput] = useState('');
  const [cliStatus, setCliStatus] = useState(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [modelOptions, setModelOptions] = useState([]);
  const [savedWidth, setSavedWidth] = usePersistedState({ key: 'ai-chat-panel-width', default: 360 });
  const { width, handleDragStart } = useResizablePanel({
    initialWidth: savedWidth,
    minWidth: 280,
    maxWidth: 700,
    direction: 'right',
    onResizeEnd: setSavedWidth
  });

  const inputRef = useRef(null);
  const listEndRef = useRef(null);

  // Muat riwayat chat dari disk sekali saat app dibuka.
  useEffect(() => {
    if (loaded) {
      return;
    }
    let cancelled = false;
    loadAiChatHistory().then((history) => {
      if (!cancelled) {
        dispatch(aiChatHistoryLoaded(history));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [loaded, dispatch]);

  // Persist riwayat setiap ada perubahan (debounced), hanya setelah load.
  const debouncedSave = useMemo(
    () =>
      debounce((next) => {
        saveAiChatHistory(next);
      }, 600),
    []
  );
  useEffect(() => () => debouncedSave.cancel(), [debouncedSave]);

  useEffect(() => {
    if (loaded) {
      debouncedSave(byWorkspace);
    }
  }, [loaded, byWorkspace, debouncedSave]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    let cancelled = false;
    getAiCliStatus()
      .then((status) => {
        if (!cancelled) setCliStatus(status);
      })
      .catch(() => {
        if (!cancelled) setCliStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'auto' });
  }, [messages.length, messages[messages.length - 1]?.text]);

  const handleSend = useCallback(() => {
    const text = input.trim();
    if (!text || pending || hasPendingPermission || !workspacePath) {
      return;
    }
    setInput('');
    dispatch(sendAiChatMessage({ workspacePath, text }));
  }, [dispatch, workspacePath, input, pending, hasPendingPermission]);

  const handleStop = useCallback(() => {
    stopAiChatRun(workspacePath);
  }, [workspacePath]);

  const handleNewChat = useCallback(() => {
    if (pending) {
      handleStop();
    }
    if (workspacePath) {
      if (activeSessionId) {
        disposeAiChatSession({ workspacePath, chatSessionId: activeSessionId });
      }
      dispatch(aiChatNewSession({ workspacePath }));
    }
  }, [dispatch, workspacePath, pending, handleStop, activeSessionId]);

  const handleDeleteSession = useCallback(() => {
    if (!activeSessionId || !workspacePath) {
      return;
    }
    if (pending) {
      handleStop();
    }
    disposeAiChatSession({ workspacePath, chatSessionId: activeSessionId });
    dispatch(aiChatSessionDeleted({ workspacePath, sessionId: activeSessionId }));
  }, [dispatch, workspacePath, activeSessionId, pending, handleStop]);

  // Konfirmasi 2 klik: klik pertama meng-arm, klik kedua menghapus seluruh
  // riwayat chat workspace ini (dari Redux + file history via debounced save).
  const handleClearAllHistory = useCallback(() => {
    if (!workspacePath || !sessions.length) {
      return;
    }
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      setTimeout(() => setConfirmClearAll(false), 3000);
      return;
    }
    if (pending) {
      handleStop();
    }
    setConfirmClearAll(false);
    sessions.forEach((s) => disposeAiChatSession({ workspacePath, chatSessionId: s.id }));
    dispatch(aiChatHistoryCleared({ workspacePath }));
  }, [dispatch, workspacePath, sessions, pending, handleStop, confirmClearAll]);

  const handleModeChange = useCallback(
    (nextMode) => {
      if (!workspacePath || nextMode === mode) {
        return;
      }
      dispatch(setAiChatMode({ workspacePath, mode: nextMode }));
    },
    [dispatch, workspacePath, mode]
  );

  const providerId = get(cliStatus, 'provider.id', null);
  const interactive = Boolean(cliStatus?.interactive);
  const effectiveModel = typeof workspace?.model === 'string' ? workspace.model : prefModel || '';

  // Daftar model dropdown: claude pakai alias statis; kimi diambil dari
  // configOptions ACP sesi yang hidup.
  useEffect(() => {
    if (!isOpen || !interactive) {
      setModelOptions([]);
      return undefined;
    }
    if (providerId === 'claude') {
      setModelOptions(CLAUDE_MODEL_OPTIONS);
      return undefined;
    }
    if (providerId && providerId !== 'claude' && workspacePath && activeSessionId) {
      let cancelled = false;
      aiChatSessionGetModels({ workspacePath, chatSessionId: activeSessionId }).then(({ models }) => {
        if (!cancelled) {
          setModelOptions([{ value: '', name: 'Default model' }, ...models]);
        }
      });
      return () => {
        cancelled = true;
      };
    }
    return undefined;
  }, [isOpen, interactive, providerId, workspacePath, activeSessionId]);

  const handleModelChange = useCallback(
    (e) => {
      if (!workspacePath) {
        return;
      }
      dispatch(setAiChatModel({ workspacePath, model: e.target.value }));
    },
    [dispatch, workspacePath]
  );

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const renderMessage = (m) => {
    if (m.role === 'tool') {
      return (
        <div key={m.id} className="ai-chat-msg tool">
          <ToolCallEntry entry={m} />
        </div>
      );
    }
    if (m.role === 'permission') {
      return (
        <div key={m.id} className="ai-chat-msg permission">
          <PermissionCard
            entry={m}
            onRespond={(requestId, optionId) =>
              dispatch(respondAiChatPermission({ workspacePath, chatSessionId: activeSessionId, requestId, optionId }))}
          />
        </div>
      );
    }
    return (
      <div key={m.id} className={`ai-chat-msg ${m.role}`}>
        <div className="ai-chat-bubble">
          {m.role === 'assistant' && m.streaming ? (
            m.text ? (
              m.text
            ) : (
              <span className="ai-chat-thinking">Thinking…</span>
            )
          ) : m.role === 'assistant' ? (
            <ChatMarkdown content={m.text} />
          ) : (
            m.text
          )}
          {m.role === 'assistant' && !m.streaming && m.text ? (
            <button
              type="button"
              className="ai-chat-copy-btn"
              onClick={() => copyToClipboard(m.text)}
              title="Copy message"
            >
              <IconCopy size={12} strokeWidth={1.5} />
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  if (!isOpen) {
    return null;
  }

  const cliFound = Boolean(cliStatus?.found);
  const hint = !cliFound
    ? cliStatus
      ? `"${cliStatus.provider.command || 'CLI'}" not found on PATH — set the provider in Preferences > AI.`
      : 'Checking CLI availability…'
    : null;

  return (
    <StyledWrapper style={{ width }} data-testid="ai-chat-panel">
      <div className="ai-chat-resize-handle" onMouseDown={handleDragStart} />
      <div className="ai-chat-header">
        <span className="ai-chat-title">
          <IconWand size={14} strokeWidth={1.5} />
          AI Chat
        </span>
        <span
          className={`ai-chat-status-dot ${cliFound ? 'configured' : ''}`}
          title={cliFound ? `${cliStatus.provider.command} ready` : 'CLI agent not found'}
        />
        <span className="ai-chat-header-actions">
          {interactive && modelOptions.length ? (
            <select
              className="ai-chat-model-select"
              value={effectiveModel}
              onChange={handleModelChange}
              disabled={pending}
              title="Model used by the CLI agent for new turns"
              data-testid="ai-chat-model"
            >
              {modelOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.name}
                </option>
              ))}
            </select>
          ) : null}
          {interactive ? (
            <span className="ai-chat-mode-toggle" role="group" aria-label="Permission mode">
              {MODE_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`ai-chat-mode-btn ${mode === option.id ? 'active' : ''}`}
                  onClick={() => handleModeChange(option.id)}
                  title={
                    option.id === 'auto'
                      ? 'File edits run automatically; commands still ask'
                      : 'Every tool action asks for your approval'
                  }
                  data-testid={`ai-chat-mode-${option.id}`}
                >
                  {option.label}
                </button>
              ))}
            </span>
          ) : null}
          <button
            type="button"
            className={`ai-chat-btn-icon ${confirmClearAll ? 'confirming' : ''}`}
            onClick={handleClearAllHistory}
            disabled={!sessions.length}
            title={confirmClearAll ? 'Click again to confirm — deletes ALL chats in this workspace' : 'Clear all chat history in this workspace'}
            data-testid="ai-chat-clear-all"
          >
            <IconTrashX size={13} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ai-chat-btn-icon"
            onClick={handleDeleteSession}
            disabled={!activeSessionId || pending}
            title="Delete this chat session"
            data-testid="ai-chat-delete-session"
          >
            <IconTrash size={13} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ai-chat-btn-icon"
            onClick={handleNewChat}
            title="New chat session"
            data-testid="ai-chat-new"
          >
            <IconPlus size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ai-chat-btn-icon"
            onClick={() => dispatch(toggleAiChatPanel())}
            title="Close AI Chat"
            data-testid="ai-chat-close"
          >
            <IconX size={14} strokeWidth={1.5} />
          </button>
        </span>
      </div>

      <div className="ai-chat-session-row">
        <select
          className="ai-chat-session-select"
          value={activeSessionId || ''}
          onChange={(e) =>
            dispatch(
              aiChatSessionSwitched({ workspacePath, sessionId: e.target.value })
            )}
          disabled={!sessions.length}
          data-testid="ai-chat-session-select"
        >
          {sessions.length === 0 && <option value="">No chats yet</option>}
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {sessionDisplayTitle(s)}
            </option>
          ))}
        </select>
      </div>

      <div className="ai-chat-messages">
        {messages.length === 0 ? (
          <div className="ai-chat-empty">
            <div className="ai-chat-empty-icon">
              <IconWand size={28} strokeWidth={1} />
            </div>
            <div>Ask anything.</div>
            <div style={{ marginTop: 4, fontSize: 11 }}>
              Runs with your logged-in CLI agent in this workspace — no API key.
            </div>
            {interactive ? (
              <div style={{ marginTop: 4, fontSize: 11 }}>
                The agent can run tools — each action {mode === 'auto' ? 'outside file edits asks' : 'asks'} for your
                approval.
              </div>
            ) : null}
          </div>
        ) : (
          messages.map(renderMessage)
        )}
        <div ref={listEndRef} />
      </div>

      <div className="ai-chat-input-area">
        {hint && (
          <div className="ai-chat-hint">
            <span className="ai-chat-hint-warn">{hint}</span>
          </div>
        )}
        <div className="ai-chat-input-row">
          <textarea
            ref={inputRef}
            className="ai-chat-input"
            rows={4}
            placeholder={
              hasPendingPermission
                ? 'Waiting for a permission decision…'
                : 'Ask anything… (Enter to send, Shift+Enter for newline)'
            }
            value={input}
            disabled={pending || !workspacePath || hasPendingPermission}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            data-testid="ai-chat-input"
          />
          {pending ? (
            <button
              type="button"
              className="ai-chat-send stop"
              onClick={handleStop}
              title="Stop"
              data-testid="ai-chat-stop"
            >
              <IconSquare size={14} strokeWidth={2} />
            </button>
          ) : (
            <button
              type="button"
              className="ai-chat-send"
              onClick={handleSend}
              disabled={!input.trim() || !workspacePath || hasPendingPermission}
              title="Send"
              data-testid="ai-chat-send"
            >
              <IconSend size={14} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </StyledWrapper>
  );
};

export default AiChatPanel;
