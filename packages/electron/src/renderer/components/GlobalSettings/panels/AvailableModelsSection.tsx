import React, { useEffect } from 'react';
import {
  getAvailableEffortLevels,
  registerModelEffortLevels,
  type EffortLevel,
} from '@nimbalyst/runtime/ai/server/effortLevels';
import {
  registerClaudeAgentCatalogFromModels,
  type ClaudeSdkModelInfo,
} from '@nimbalyst/runtime/ai/claudeAgentModelCatalog';
import type { Model } from '../../Settings/SettingsView';
import { supportsEffortLevel } from '../../../utils/modelUtils';
import { useModelEffortLevelsVersion } from '../../../hooks/useModelEffortLevelsVersion';
import { settingAnchor, type SettingId } from '../../Settings/settingsControls';

export interface ModelEffortDefaultsProps {
  /** Pinned default effort per model id. A model with no entry uses its last-used effort. */
  effortDefaults: Record<string, EffortLevel>;
  /** `null` clears the pin. */
  onEffortDefaultChange: (modelId: string, level: EffortLevel | null) => void;
}

/**
 * Checkbox list that trims which of a provider's models reach the session picker,
 * with an optional default effort per model.
 *
 * A model is checked when it is visible (i.e. NOT in the provider's `hiddenModels`
 * denylist). Unchecking hides it; future new variants appear checked by default.
 * A hidden model keeps its pinned effort, so showing it again restores it.
 */
export function AvailableModelsSection({
  models,
  hiddenModels,
  loading,
  onVisibilityToggle,
  onSetAllVisible,
  effort,
  settingId,
}: {
  settingId: SettingId;
  models: Model[];
  hiddenModels: string[];
  loading: boolean;
  onVisibilityToggle: (modelId: string, visible: boolean) => void;
  onSetAllVisible: (visible: boolean) => void;
  effort?: ModelEffortDefaultsProps;
}) {
  // Gemini CLI families report their effort levels with the model catalog.
  // Register them so each row offers that model's own levels, and re-render
  // when the registry changes.
  useEffect(() => {
    registerClaudeAgentCatalogFromModels(models as readonly { claudeSdkModel?: ClaudeSdkModelInfo }[]);
    registerModelEffortLevels(models as readonly { id: string; effortLevels?: readonly string[] }[]);
  }, [models]);
  useModelEffortLevelsVersion();

  const showEffortColumn = Boolean(effort) && models.some((model) => supportsEffortLevel(model.id));

  return (
    <div {...settingAnchor(settingId)} className="available-models-section provider-panel-section py-4 mb-4 border-b border-[var(--nim-border)] last:border-b-0 last:mb-0 last:pb-0">
      <h4 className="provider-panel-section-title text-base font-semibold mb-3 text-[var(--nim-text)]">Available models</h4>
      {loading && (
        <div className="models-loading text-sm text-[var(--nim-text-muted)] py-2">Loading models...</div>
      )}
      {!loading && models.length > 0 && (
        <div className="models-section">
          <div className="models-header flex items-center justify-between mb-3">
            <span className="text-sm text-[var(--nim-text-muted)]">Uncheck models to hide them from the picker:</span>
            <div className="models-actions flex gap-2">
              <button
                className="models-action-btn text-xs py-1 px-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer transition-all"
                onClick={() => onSetAllVisible(true)}
              >
                Show all
              </button>
              <button
                className="models-action-btn text-xs py-1 px-2 rounded bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] text-[var(--nim-text-muted)] hover:text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)] cursor-pointer transition-all"
                onClick={() => onSetAllVisible(false)}
              >
                Hide all
              </button>
            </div>
          </div>
          {showEffortColumn && (
            <div className="models-effort-column-header flex justify-end pr-3 mb-1">
              <span className="w-[116px] text-[11px] uppercase tracking-wide text-[var(--nim-text-faint)]">Default effort</span>
            </div>
          )}
          <div className="models-grid flex flex-col gap-2">
            {models.map((model) => {
              const visible = !hiddenModels.includes(model.id);
              return (
                <div
                  key={model.id}
                  className="model-row flex items-center gap-3 py-2 px-3 rounded-md bg-[var(--nim-bg-secondary)] border border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)]"
                >
                  <label className="model-checkbox flex items-center gap-3 flex-1 min-w-0 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={visible}
                      onChange={(e) => onVisibilityToggle(model.id, e.target.checked)}
                      className="w-4 h-4 cursor-pointer accent-[var(--nim-primary)]"
                    />
                    <span className="text-sm text-[var(--nim-text)] truncate">{model.name}</span>
                  </label>
                  {effort && supportsEffortLevel(model.id) && (
                    <ModelEffortSelect
                      modelId={model.id}
                      modelName={model.name}
                      value={effort.effortDefaults[model.id]}
                      dimmed={!visible}
                      onChange={(level) => effort.onEffortDefaultChange(model.id, level)}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <p className="text-[11px] text-[var(--nim-text-faint)] leading-relaxed mt-3">
            {showEffortColumn
              ? 'Unchecked models are hidden from the session model picker. A default effort applies to new sessions and when switching to that model; leave it blank to use the last effort you picked for that model.'
              : 'Unchecked models are hidden from the session model picker. New models appear automatically.'}
          </p>
        </div>
      )}
      {!loading && models.length === 0 && (
        <div className="models-loading text-sm text-[var(--nim-text-muted)] py-2">No models available.</div>
      )}
    </div>
  );
}

function ModelEffortSelect({
  modelId,
  modelName,
  value,
  dimmed,
  onChange,
}: {
  modelId: string;
  modelName: string;
  value: EffortLevel | undefined;
  dimmed: boolean;
  onChange: (level: EffortLevel | null) => void;
}) {
  const levels = getAvailableEffortLevels(modelId);
  // A pin the model no longer offers (its catalog changed) still shows, so the
  // user can see and clear it rather than have it silently disappear.
  const options = value && !levels.some((entry) => entry.key === value)
    ? [...levels, { key: value, label: value }]
    : levels;
  return (
    <select
      aria-label={`Default effort for ${modelName}`}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value ? (e.target.value as EffortLevel) : null)}
      className={`model-effort-select w-[116px] shrink-0 text-xs py-1 px-2 rounded border border-[var(--nim-border)] bg-[var(--nim-bg)] cursor-pointer ${
        value ? 'text-[var(--nim-text)]' : 'text-[var(--nim-text-faint)]'
      } ${dimmed ? 'opacity-50' : ''}`}
    >
      <option value="">Last used</option>
      {options.map((entry) => (
        <option key={entry.key} value={entry.key}>{entry.label}</option>
      ))}
    </select>
  );
}
