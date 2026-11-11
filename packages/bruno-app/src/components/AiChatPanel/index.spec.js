import '@testing-library/jest-dom';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { ThemeProvider } from 'styled-components';
import aiChatReducer, {
  toggleAiChatPanel,
  aiChatHistoryLoaded
} from 'providers/ReduxStore/slices/aiChat';
import {
  getAiCliStatus,
  loadAiChatHistory,
  saveAiChatHistory,
  aiChatSessionGetModels
} from 'utils/git-ai';
import AiChatPanel from './index';

jest.mock('utils/git-ai', () => ({
  getAiCliStatus: jest.fn(),
  loadAiChatHistory: jest.fn(),
  saveAiChatHistory: jest.fn(),
  aiChatSessionGetModels: jest.fn(),
  aiCliChatSend: jest.fn(),
  aiChatSessionSend: jest.fn(),
  aiChatPermissionRespond: jest.fn(),
  aiChatSessionDispose: jest.fn(),
  aiChatSessionSetMode: jest.fn(),
  aiChatSessionSetModel: jest.fn()
}));

const theme = {
  bg: '#1e1e1e',
  text: '#ffffff',
  border: { radius: { sm: '4px', md: '6px' } },
  sidebar: { bg: '#111827' },
  font: { monospace: 'monospace' },
  input: {
    border: '#374151',
    bg: '#111827',
    focusBorder: '#6366f1'
  },
  colors: {
    accent: '#6366f1',
    text: {
      muted: '#9ca3af',
      danger: '#ef4444',
      green: '#22c55e',
      link: '#6366f1',
      warning: '#f59e0b'
    },
    bg: { danger: '#ef4444' }
  }
};

const createStore = ({
  isOpen = false,
  permissionMode = 'approval',
  provider = { id: 'claude' },
  claudeModel = '',
  workspaces = []
} = {}) => {
  const store = configureStore({
    reducer: {
      aiChat: aiChatReducer,
      app: (
        state = {
          preferences: {
            ai: {
              cliResolver: {
                provider,
                permissionMode,
                claude: { model: claudeModel }
              }
            }
          }
        }
      ) => state,
      workspaces: (state = { workspaces, activeWorkspaceUid: workspaces[0]?.uid || null }) => state
    }
  });
  if (isOpen) {
    store.dispatch(toggleAiChatPanel());
  }
  store.dispatch(aiChatHistoryLoaded({ byWorkspace: {} }));
  return store;
};

const renderPanel = (store) =>
  render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <AiChatPanel />
      </ThemeProvider>
    </Provider>
  );

describe('AiChatPanel', () => {
  beforeAll(() => {
    window.HTMLElement.prototype.scrollIntoView = jest.fn();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    getAiCliStatus.mockResolvedValue({
      found: true,
      interactive: true,
      provider: { id: 'claude', command: 'claude' }
    });
    loadAiChatHistory.mockResolvedValue({ byWorkspace: {} });
    saveAiChatHistory.mockResolvedValue(undefined);
    aiChatSessionGetModels.mockResolvedValue({ models: [] });
  });

  it('renders nothing while the panel is closed', () => {
    const { container } = renderPanel(createStore({ isOpen: false }));
    expect(container.firstChild).toBeNull();
  });

  it('renders the panel with header controls once the CLI status loads', async () => {
    renderPanel(createStore({ isOpen: true, claudeModel: 'haiku' }));

    expect(await screen.findByTestId('ai-chat-panel')).toBeInTheDocument();
    expect(screen.getByText('AI Chat')).toBeInTheDocument();

    // Mode toggle (interactive provider) defaults to approval.
    expect(screen.getByTestId('ai-chat-mode-approval')).toHaveClass('active');
    expect(screen.getByTestId('ai-chat-mode-auto')).not.toHaveClass('active');

    // Claude exposes the static model aliases; pref model is preselected.
    const modelSelect = await screen.findByTestId('ai-chat-model');
    expect(modelSelect).toBeInTheDocument();
    await waitFor(() => expect(modelSelect).toHaveValue('haiku'));

    expect(getAiCliStatus).toHaveBeenCalled();
  });

  it('honours the auto permission mode preference', async () => {
    renderPanel(createStore({ isOpen: true, permissionMode: 'auto' }));

    expect(await screen.findByTestId('ai-chat-mode-auto')).toHaveClass('active');
  });

  it('shows the empty state prompt in the workspace', async () => {
    renderPanel(
      createStore({ isOpen: true, workspaces: [{ uid: 'w1', pathname: '/tmp/ws' }] })
    );

    expect(await screen.findByText('Ask anything.')).toBeInTheDocument();
    expect(screen.getByTestId('ai-chat-input')).toBeEnabled();
  });
});
