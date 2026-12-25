import React, { useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { isOllamaCloudEndpoint, type OllamaUsageSettings } from '../../../../shared/ollamaAccountUsage';
import { activeWorkspacePathAtom } from '../../../store/atoms/openProjects';
import { ollamaUsageSettingsVersionAtom } from '../../../store/atoms/providerUsageAtoms';
import { SETTINGS_CONTROLS, settingAnchor } from '../../Settings/settingsControls';

interface Props {
  endpoints: { id: string; name: string; baseUrl: string; hasApiKey: boolean }[];
  reloadEndpoints: () => Promise<void>;
}

export function OllamaUsageSettingsControl({ endpoints, reloadEndpoints }: Props) {
  const workspace = useAtomValue(activeWorkspacePathAtom);
  return workspace ? <ProjectOllamaUsageSettings key={workspace} workspace={workspace} endpoints={endpoints} reloadEndpoints={reloadEndpoints} /> : null;
}

function ProjectOllamaUsageSettings({ workspace, endpoints, reloadEndpoints }: Props & { workspace: string }) {
  const version = useAtomValue(ollamaUsageSettingsVersionAtom);
  const [settings, setSettings] = useState<OllamaUsageSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (version) void reloadEndpoints();
  }, [version, reloadEndpoints]);

  useEffect(() => {
    let current = true;
    setError(false);
    // The project rail also tells main which workspace is active after a switch.
    const timer = setTimeout(() => {
      window.electronAPI.invoke('ollama-usage:get-settings', workspace).then((settings: OllamaUsageSettings | null) => {
        if (current && settings) setSettings(settings);
      }).catch(() => { if (current) setError(true); });
    }, 0);
    return () => { current = false; clearTimeout(timer); };
  }, [workspace, version]);

  const cloudEndpoints = endpoints.filter(endpoint => isOllamaCloudEndpoint(endpoint.baseUrl));
  if (!settings?.enabled && cloudEndpoints.length === 0) return null;
  const choices = cloudEndpoints.filter(endpoint => endpoint.hasApiKey);
  const endpointId = choices.find(endpoint => endpoint.id === settings?.endpointId)?.id ?? '';

  async function save(next: OllamaUsageSettings) {
    setSaving(true);
    setError(false);
    try {
      if (!await window.electronAPI.invoke('ollama-usage:set-settings', workspace, next)) setError(true);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section {...settingAnchor('openai-compatible.ollama-usage')} className="ollama-usage-settings mb-4 border-b border-nim pb-4">
      <label className="flex items-center gap-2 text-sm font-medium text-nim">
        <input
          type="checkbox"
          checked={settings?.enabled ?? false}
          disabled={saving || !settings}
          onChange={event => { if (settings) void save({ ...settings, enabled: event.target.checked }); }}
        />
        {SETTINGS_CONTROLS['openai-compatible.ollama-usage'].title}
      </label>
      {settings?.enabled && (
        <label className="mt-2 flex flex-col gap-1 text-xs text-nim-muted">
          Ollama Cloud endpoint
          <select
            className="rounded border border-nim bg-nim-secondary p-2 text-sm text-nim"
            disabled={saving}
            value={endpointId}
            onChange={event => { void save({ ...settings, endpointId: event.target.value || null }); }}
          >
            <option value="">Select an endpoint</option>
            {choices.map(endpoint => <option value={endpoint.id} key={endpoint.id}>{endpoint.name}</option>)}
          </select>
          {choices.length === 0 && <span>Add an endpoint at https://ollama.com with an Ollama API key to see usage.</span>}
        </label>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-nim-error">Could not update Ollama Cloud usage settings.</p>}
    </section>
  );
}
