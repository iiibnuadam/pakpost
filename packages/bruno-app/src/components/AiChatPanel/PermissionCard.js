import { IconShieldCheck, IconCheck, IconX } from '@tabler/icons';

const isApprovalOutcome = (outcome) => /approve|allow/i.test(String(outcome || ''));

const outcomeLabel = (outcome) => {
  const value = String(outcome || '');
  if (/always/i.test(value)) {
    return isApprovalOutcome(value) ? 'Approved for session' : 'Rejected for session';
  }
  return isApprovalOutcome(value) ? 'Approved' : 'Rejected';
};

const optionStyle = (kind) => {
  if (/reject|deny/i.test(String(kind || ''))) {
    return 'danger';
  }
  if (/always/i.test(String(kind || ''))) {
    return 'secondary';
  }
  return 'primary';
};

const PermissionCard = ({ entry, onRespond }) => {
  if (entry.status === 'pending') {
    return (
      <div className="ai-chat-permission pending" data-testid="ai-chat-permission">
        <div className="ai-chat-permission-head">
          <IconShieldCheck size={13} strokeWidth={1.5} />
          <span className="ai-chat-permission-title">{entry.title || entry.toolName || 'Tool'} wants to run</span>
        </div>
        {entry.summary ? <div className="ai-chat-permission-summary">{entry.summary}</div> : null}
        <div className="ai-chat-permission-actions">
          {(entry.options || []).map((option) => (
            <button
              key={option.optionId}
              type="button"
              className={`ai-chat-permission-btn ${optionStyle(option.kind || option.optionId)}`}
              onClick={() => onRespond(entry.requestId, option.optionId)}
              data-testid={`ai-chat-permission-${option.optionId}`}
            >
              {option.name || option.optionId}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const approved = isApprovalOutcome(entry.outcome);
  return (
    <div
      className={`ai-chat-permission resolved ${approved ? 'approved' : 'rejected'}`}
      data-testid="ai-chat-permission-resolved"
    >
      {approved ? <IconCheck size={12} strokeWidth={2} /> : <IconX size={12} strokeWidth={2} />}
      <span className="ai-chat-permission-title">{entry.title || entry.toolName || 'Tool'}</span>
      <span className="ai-chat-permission-outcome">
        {outcomeLabel(entry.outcome)}
        {entry.auto ? ' (auto)' : ''}
      </span>
    </div>
  );
};

export default PermissionCard;
