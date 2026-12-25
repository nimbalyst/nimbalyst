import React, { useCallback, useEffect, useState } from 'react';
import { ProviderConfig } from '../../Settings/SettingsView';
import { SettingsToggle } from '../SettingsToggle';
import { OllamaUsageSettingsControl } from './OllamaUsageSettingsControl';
import { settingAnchor } from '../../Settings/settingsControls';

/** Endpoint as returned by the main process; the key itself never leaves main. */
interface EndpointView {
  id: string;
  name: string;
  baseUrl: string;
  manualModelIds?: string[];
  hasApiKey: boolean;
}

interface EndpointDraft {
  id?: string;
  name: string;
  baseUrl: string;
  /** Empty keeps the saved key when editing. */
  apiKey: string;
  removeKey: boolean;
  manualModelIds: string;
}

type TestResult = { status: 'testing' } | { status: 'success'; modelIds: string[] } | { status: 'error'; error: string };

interface OpenAICompatiblePanelProps {
  config: ProviderConfig;
  onToggle: (enabled: boolean) => void;
}

const inputClass =
  'api-key-input w-full py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text)] outline-none font-mono focus:border-[var(--nim-primary)]';
const buttonClass =
  'models-action-btn text-xs py-1.5 px-3 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer transition-all disabled:opacity-60';

function parseManualIds(text: string): string[] {
  return [...new Set(text.split(/[\n,]/).map((id) => id.trim()).filter(Boolean))];
}

function emptyDraft(): EndpointDraft {
  return { name: '', baseUrl: '', apiKey: '', removeKey: false, manualModelIds: '' };
}

export function OpenAICompatiblePanel({ config, onToggle }: OpenAICompatiblePanelProps) {
  const [endpoints, setEndpoints] = useState<EndpointView[]>([]);
  const [draft, setDraft] = useState<EndpointDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});

  const load = useCallback(async () => {
    try {
      setEndpoints(await window.electronAPI.invoke('openai-compatible:list'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!draft) return;
    setError(null);
    try {
      const next: EndpointView[] = await window.electronAPI.invoke('openai-compatible:save', {
        id: draft.id,
        name: draft.name,
        baseUrl: draft.baseUrl,
        manualModelIds: parseManualIds(draft.manualModelIds),
        // undefined keeps the saved key; '' removes it.
        apiKey: draft.removeKey ? '' : draft.apiKey ? draft.apiKey : undefined,
      });
      setEndpoints(next);
      setDraft(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      setEndpoints(await window.electronAPI.invoke('openai-compatible:remove', id));
      setTests(({ [id]: _removed, ...rest }) => rest);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const test = async (id: string) => {
    setTests((prev) => ({ ...prev, [id]: { status: 'testing' } }));
    const result = await window.electronAPI.invoke('openai-compatible:test', id);
    setTests((prev) => ({
      ...prev,
      [id]: result?.success
        ? { status: 'success', modelIds: result.modelIds ?? [] }
        : { status: 'error', error: result?.error ?? 'Test failed' },
    }));
  };

  return (
    <div className="provider-panel openai-compatible-panel flex flex-col">
      <div className="provider-panel-header mb-6 pb-4 border-b border-[var(--nim-border)]">
        <h3 className="provider-panel-title text-xl font-semibold leading-tight mb-2 text-[var(--nim-text)]">OpenAI-compatible endpoints</h3>
        <p className="provider-panel-description text-sm leading-relaxed text-[var(--nim-text-muted)]">
          Chat with any server that offers the OpenAI chat completions API, such as vLLM, Ollama, llama.cpp or a hosted router.
          Each endpoint has a base URL and an optional API key. Models are read from the endpoint, and you can add model ids by hand.
        </p>
      </div>

      <SettingsToggle variant="enable" settingId="openai-compatible.enabled" checked={config.enabled} onChange={onToggle} />
      <OllamaUsageSettingsControl endpoints={endpoints} reloadEndpoints={load} />

      {config.enabled && (
        <div {...settingAnchor('openai-compatible.endpoints')} className="provider-panel-section py-4 mb-4">
          <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Endpoints</h4>

          {endpoints.length === 0 && !draft && (
            <div className="text-sm text-[var(--nim-text-muted)] py-2">No endpoints yet.</div>
          )}

          <div className="flex flex-col gap-3">
            {endpoints.map((endpoint) => {
              const result = tests[endpoint.id];
              return (
                <div key={endpoint.id} className="openai-compatible-endpoint py-3 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)]">
                  <div className="flex items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm font-medium text-[var(--nim-text)]">{endpoint.name}</div>
                      <div className="text-xs font-mono text-[var(--nim-text-muted)] truncate">{endpoint.baseUrl}</div>
                      <div className="text-xs text-[var(--nim-text-muted)]">
                        {endpoint.hasApiKey ? 'API key saved' : 'No API key'}
                        {endpoint.manualModelIds?.length ? ` · Manual models: ${endpoint.manualModelIds.join(', ')}` : ''}
                      </div>
                    </div>
                    <button className={buttonClass} onClick={() => test(endpoint.id)} disabled={result?.status === 'testing'}>
                      {result?.status === 'testing' ? 'Testing...' : 'Test and refresh models'}
                    </button>
                    <button
                      className={buttonClass}
                      onClick={() => setDraft({
                        id: endpoint.id,
                        name: endpoint.name,
                        baseUrl: endpoint.baseUrl,
                        apiKey: '',
                        removeKey: false,
                        manualModelIds: (endpoint.manualModelIds ?? []).join('\n'),
                      })}
                    >
                      Edit
                    </button>
                    <button className={buttonClass} onClick={() => remove(endpoint.id)}>Remove</button>
                  </div>
                  {result?.status === 'success' && (
                    <div className="text-xs mt-2 text-[var(--nim-success)]">
                      {result.modelIds.length === 0
                        ? 'Connected. The endpoint listed no models; add model ids by hand.'
                        : `Connected. ${result.modelIds.length} model${result.modelIds.length === 1 ? '' : 's'}: ${result.modelIds.join(', ')}`}
                    </div>
                  )}
                  {result?.status === 'error' && (
                    <div className="text-xs mt-2 text-[var(--nim-error)]">{result.error}</div>
                  )}
                </div>
              );
            })}
          </div>

          {draft ? (
            <div className="mt-4 flex flex-col gap-2 py-3 px-3 rounded-md border border-[var(--nim-border)]">
              <label className="text-xs text-[var(--nim-text-muted)]">
                Name
                <input className={inputClass} value={draft.name} placeholder="Local vLLM" onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
              </label>
              <label className="text-xs text-[var(--nim-text-muted)]">
                Base URL (a bare host gets /v1 added)
                <input className={inputClass} value={draft.baseUrl} placeholder="http://127.0.0.1:8000/v1" onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })} />
              </label>
              <label className="text-xs text-[var(--nim-text-muted)]">
                API key (optional{draft.id ? '; leave empty to keep the saved key. A saved key is cleared if the scheme, host or port changes' : ''})
                <input
                  className={inputClass}
                  type="password"
                  value={draft.apiKey}
                  disabled={draft.removeKey}
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                />
              </label>
              {draft.id && endpoints.find((e) => e.id === draft.id)?.hasApiKey && (
                <label className="flex items-center gap-2 text-xs text-[var(--nim-text-muted)]">
                  <input type="checkbox" checked={draft.removeKey} onChange={(e) => setDraft({ ...draft, removeKey: e.target.checked, apiKey: '' })} />
                  Remove the saved API key
                </label>
              )}
              <label className="text-xs text-[var(--nim-text-muted)]">
                Model ids to add by hand (one per line; use when the endpoint does not list models)
                <textarea
                  className={`${inputClass} min-h-[64px]`}
                  value={draft.manualModelIds}
                  placeholder="meta-llama/Llama-3-70b"
                  onChange={(e) => setDraft({ ...draft, manualModelIds: e.target.value })}
                />
              </label>
              <div className="flex gap-2 mt-1">
                <button className={buttonClass} onClick={save}>{draft.id ? 'Save' : 'Add endpoint'}</button>
                <button className={buttonClass} onClick={() => { setDraft(null); setError(null); }}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="mt-4">
              <button className={buttonClass} onClick={() => setDraft(emptyDraft())}>Add endpoint</button>
            </div>
          )}

          {error && <div className="test-error text-xs mt-2 text-[var(--nim-error)]">{error}</div>}
        </div>
      )}
    </div>
  );
}
