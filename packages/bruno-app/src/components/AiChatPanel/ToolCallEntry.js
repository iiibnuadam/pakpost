import { useState } from 'react';
import { IconTool, IconCheck, IconX, IconChevronRight, IconChevronDown } from '@tabler/icons';

const PREVIEW_LIMIT = 500;

const preview = (text) => {
  const value = String(text || '');
  return value.length > PREVIEW_LIMIT ? `${value.slice(0, PREVIEW_LIMIT)}…` : value;
};

const ToolCallEntry = ({ entry }) => {
  const [expanded, setExpanded] = useState(false);
  const status = entry.status || 'running';

  return (
    <div className={`ai-chat-tool status-${status}`} data-testid="ai-chat-tool">
      <button
        type="button"
        className="ai-chat-tool-header"
        onClick={() => setExpanded((v) => !v)}
        title={expanded ? 'Collapse' : 'Expand'}
      >
        {expanded ? (
          <IconChevronDown size={12} strokeWidth={1.5} />
        ) : (
          <IconChevronRight size={12} strokeWidth={1.5} />
        )}
        <IconTool size={12} strokeWidth={1.5} className="ai-chat-tool-icon" />
        <span className="ai-chat-tool-title">{entry.title || entry.toolName || 'tool'}</span>
        <span className="ai-chat-tool-status">
          {status === 'running' ? (
            <>
              <span className="ai-chat-tool-spinner" />
              running
            </>
          ) : status === 'completed' ? (
            <>
              <IconCheck size={11} strokeWidth={2} />
              done
            </>
          ) : (
            <>
              <IconX size={11} strokeWidth={2} />
              error
            </>
          )}
        </span>
      </button>
      {expanded ? (
        <div className="ai-chat-tool-body">
          {entry.rawInput ? (
            <div className="ai-chat-tool-section">
              <div className="ai-chat-tool-label">Input</div>
              <pre>{preview(entry.rawInput)}</pre>
            </div>
          ) : null}
          {entry.rawOutput ? (
            <div className="ai-chat-tool-section">
              <div className="ai-chat-tool-label">Output</div>
              <pre>{preview(entry.rawOutput)}</pre>
            </div>
          ) : null}
          {!entry.rawInput && !entry.rawOutput ? (
            <div className="ai-chat-tool-label">No details</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

export default ToolCallEntry;
