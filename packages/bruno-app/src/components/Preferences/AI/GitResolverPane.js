import { useEffect, useState } from 'react';
import get from 'lodash/get';
import { getAiCliStatus } from 'utils/git-ai';

const PROVIDER_OPTIONS = [
  { id: 'claude', label: 'Claude Code CLI' },
  { id: 'kimi', label: 'Kimi CLI' },
  { id: 'antigravity', label: 'Antigravity CLI' },
  { id: 'custom', label: 'Custom command' }
];

const INTERACTIVE_PROVIDERS = ['claude', 'kimi', 'antigravity'];

const PERMISSION_MODE_OPTIONS = [
  { id: 'approval', label: 'Approval — every tool action asks first' },
  { id: 'auto', label: 'Auto-edits — file edits run automatically, commands still ask' }
];

const CLAUDE_MODEL_OPTIONS = [
  { value: '', label: 'Default (latest)' },
  { value: 'opus', label: 'Opus' },
  { value: 'sonnet', label: 'Sonnet' },
  { value: 'haiku', label: 'Haiku' },
  { value: 'fable', label: 'Fable' }
];

const CLAUDE_EFFORT_OPTIONS = [
  { value: '', label: 'Default' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'xhigh', label: 'X-High' },
  { value: 'max', label: 'Max' }
];

const GitResolverPane = ({ formik }) => {
  const provider = get(formik.values, 'cliResolver.provider', 'claude');
  const permissionMode = get(formik.values, 'cliResolver.permissionMode', 'approval');
  const customCommand = get(formik.values, 'cliResolver.custom.command', '');
  const customArgs = get(formik.values, 'cliResolver.custom.args', '-p {prompt}');
  const [cliStatus, setCliStatus] = useState(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    getAiCliStatus()
      .then((status) => {
        if (!cancelled) setCliStatus(status);
      })
      .catch(() => {
        if (!cancelled) setCliStatus(null);
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [provider, customCommand]);

  return (
    <div className="ai-tab-panel" role="tabpanel">
      <div className="ai-master flex items-center justify-between gap-4 px-3.5 py-3 mb-4">
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-[13px] font-semibold">CLI agent</span>
          <span className="ai-master-summary text-[11px]">
            One CLI agent powers both the AI Chat panel and the git conflict resolver — it runs with the
            login you already have on this machine, no API key needed.
          </span>
        </div>
      </div>

      <div className="ai-section-header text-[11px] font-medium uppercase tracking-wider mb-2">CLI agent</div>
      <div className="provider-row px-3.5 py-3 flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <label className="key-section-label text-[11px] w-20 flex-shrink-0">Provider</label>
          <select
            className="model-select"
            value={provider}
            onChange={(e) => formik.setFieldValue('cliResolver.provider', e.target.value)}
            data-testid="git-resolver-provider"
          >
            {PROVIDER_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        {provider === 'custom' && (
          <>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Command</label>
              <input
                type="text"
                className="key-input flex-1 px-2 py-1 text-xs"
                placeholder="e.g. my-agent"
                value={customCommand}
                onChange={(e) => formik.setFieldValue('cliResolver.custom.command', e.target.value)}
                data-testid="git-resolver-command"
              />
            </div>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Args</label>
              <input
                type="text"
                className="key-input flex-1 px-2 py-1 text-xs"
                placeholder="-p {prompt}"
                value={customArgs}
                onChange={(e) => formik.setFieldValue('cliResolver.custom.args', e.target.value)}
                data-testid="git-resolver-args"
              />
            </div>
          </>
        )}

        {INTERACTIVE_PROVIDERS.includes(provider) && (
          <div className="flex items-center gap-3">
            <label className="key-section-label text-[11px] w-20 flex-shrink-0">Chat mode</label>
            <select
              className="model-select"
              value={permissionMode === 'auto' ? 'auto' : 'approval'}
              onChange={(e) => formik.setFieldValue('cliResolver.permissionMode', e.target.value)}
              data-testid="git-resolver-permission-mode"
            >
              {PERMISSION_MODE_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {provider === 'claude' && (
          <>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Model</label>
              <select
                className="model-select"
                value={get(formik.values, 'cliResolver.claude.model', '')}
                onChange={(e) => formik.setFieldValue('cliResolver.claude.model', e.target.value)}
                data-testid="git-resolver-claude-model"
              >
                {CLAUDE_MODEL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Effort</label>
              <select
                className="model-select"
                value={get(formik.values, 'cliResolver.claude.effort', '')}
                onChange={(e) => formik.setFieldValue('cliResolver.claude.effort', e.target.value)}
                data-testid="git-resolver-claude-effort"
              >
                {CLAUDE_EFFORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        {provider === 'kimi' && (
          <div className="flex items-center gap-3">
            <label className="key-section-label text-[11px] w-20 flex-shrink-0">Model</label>
            <input
              type="text"
              className="key-input flex-1 px-2 py-1 text-xs"
              placeholder="Model id, e.g. kimi-code/k3 — empty uses the CLI default"
              value={get(formik.values, 'cliResolver.kimi.model', '')}
              onChange={(e) => formik.setFieldValue('cliResolver.kimi.model', e.target.value)}
              data-testid="git-resolver-kimi-model"
            />
          </div>
        )}

        {provider === 'antigravity' && (
          <>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Model</label>
              <input
                type="text"
                className="key-input flex-1 px-2 py-1 text-xs"
                placeholder="Base model id from agy models — the panel dropdown also lists them live"
                value={get(formik.values, 'cliResolver.antigravity.model', '')}
                onChange={(e) => formik.setFieldValue('cliResolver.antigravity.model', e.target.value)}
                data-testid="git-resolver-antigravity-model"
              />
            </div>
            <div className="flex items-center gap-3">
              <label className="key-section-label text-[11px] w-20 flex-shrink-0">Effort</label>
              <select
                className="model-select"
                value={get(formik.values, 'cliResolver.antigravity.effort', '')}
                onChange={(e) => formik.setFieldValue('cliResolver.antigravity.effort', e.target.value)}
                data-testid="git-resolver-antigravity-effort"
              >
                {CLAUDE_EFFORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="keyless-hint text-[11px]">
              Antigravity runs as an interactive ACP session in the AI Chat panel — approval cards, mode toggle,
              and a live model dropdown. Effort here applies to the one-shot (git conflict) flow; in chat, pick an
              effort-specific model variant from the panel dropdown.
            </div>
          </>
        )}

        <div className="keyless-hint text-[11px]">
          {'{prompt}'} is replaced with the full conflict-resolution request. The CLI must support a
          non-interactive (print) mode.
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`status-dot ${cliStatus?.found ? 'configured' : ''}`}
            style={{ width: 8, height: 8, borderRadius: '50%', display: 'inline-block' }}
          />
          <span className={`provider-status ${cliStatus?.found ? 'configured' : ''} text-[11px]`}>
            {checking
              ? 'Checking…'
              : cliStatus?.found
                ? `${cliStatus.provider.command} found at ${cliStatus.path}`
                : cliStatus
                  ? `${cliStatus.provider.command || 'CLI'} not found on PATH — install it or pick another provider`
                  : 'Could not check CLI availability'}
          </span>
        </div>
      </div>
    </div>
  );
};

export default GitResolverPane;
