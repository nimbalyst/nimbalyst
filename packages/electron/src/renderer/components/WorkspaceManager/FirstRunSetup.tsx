import React, { useEffect, useState } from 'react';
import {
  readOnboardingSetupDraft,
  saveOnboardingSetupDraft,
} from '../../utils/onboardingCompletion';

const REFERRAL_OPTIONS = [
  { value: '', label: 'No answer' },
  { value: 'search', label: 'Search' },
  { value: 'social', label: 'Social' },
  { value: 'friend', label: 'Friend' },
  { value: 'ai', label: 'AI' },
  { value: 'ad', label: 'Ad' },
  { value: 'youtube', label: 'YouTube' },
  { value: 'github', label: 'GitHub' },
  { value: 'course_training', label: 'Course/Training' },
  { value: 'podcast', label: 'Podcast' },
  { value: 'newsletter_article', label: 'Newsletter/Article' },
  { value: 'other', label: 'Other' },
];

const SOCIAL_MEDIA_OPTIONS = ['LinkedIn', 'Twitter/X', 'Reddit', 'TikTok', 'YouTube', 'Instagram', 'Facebook', 'Other'];

const DETAIL_PROMPTS: Record<string, string> = {
  ai: 'What did you ask, and which assistant?',
  search: 'What did you search for?',
  other: 'Where did you hear about it?',
};

/** `category` or `category:detail`, the shape the onboarding analytics split. */
export function composeReferralSource(category: string, detail: string): string | null {
  if (!category) return null;
  const trimmed = detail.trim();
  return trimmed ? `${category}:${trimmed}` : category;
}

function splitReferralSource(value: string | null): { category: string; detail: string } {
  if (!value) return { category: '', detail: '' };
  const index = value.indexOf(':');
  return index === -1 ? { category: value, detail: '' } : { category: value.slice(0, index), detail: value.slice(index + 1) };
}

/**
 * The first-run setup on the start page is two unrelated things, rendered
 * apart: which mode the app runs in (a product setting) and how the user heard
 * about Nimbalyst (an optional question for us). Nothing here is required and
 * nothing blocks opening a project. Each keeps its answer in the shared draft,
 * which is saved when the first project opens (see
 * completeFirstRunSetupIfPending).
 */

/** Developer or Standard mode. No surrounding card: it is a choice, not a form. */
export const FirstRunModeChoice: React.FC = () => {
  const [developerMode, setDeveloperMode] = useState(() => readOnboardingSetupDraft().developerMode);

  useEffect(() => {
    saveOnboardingSetupDraft({ ...readOnboardingSetupDraft(), developerMode });
  }, [developerMode]);

  const modeOption = (value: boolean, title: string, description: string) => (
    <label
      className={`first-run-setup-mode flex items-start gap-3 rounded-md border p-3 cursor-pointer ${
        developerMode === value
          ? 'border-[var(--nim-primary)] bg-[color-mix(in_srgb,var(--nim-primary)_10%,transparent)]'
          : 'border-[var(--nim-border)] hover:bg-[var(--nim-bg-hover)]'
      }`}
    >
      <input
        type="radio"
        name="first-run-mode"
        className="mt-1 accent-[var(--nim-primary)]"
        checked={developerMode === value}
        onChange={() => setDeveloperMode(value)}
      />
      <span>
        <span className="block text-[13px] font-medium text-[var(--nim-text)]">{title}</span>
        <span className="block text-[12px] text-[var(--nim-text-muted)]">{description}</span>
      </span>
    </label>
  );

  return (
    <section className="first-run-mode-choice" role="radiogroup" aria-labelledby="first-run-mode-title">
      <h3 id="first-run-mode-title" className="m-0 mb-2 text-[12px] font-semibold uppercase tracking-[0.04em] text-[var(--nim-text-faint)]">
        Choose a mode
      </h3>
      <div className="grid grid-cols-2 gap-2">
        {modeOption(true, 'Developer', 'Adds git worktree sessions, a terminal button, pull request review, run scripts and GitHub settings.')}
        {modeOption(false, 'Standard', 'Documents, agents and trackers without the git tooling.')}
      </div>
      <p className="m-0 mt-2 text-[12px] text-[var(--nim-text-faint)]">You can switch modes later in Settings, under Advanced.</p>
    </section>
  );
};

/** "How did you hear about Nimbalyst?" Optional, and shown apart from the mode choice. */
export const FirstRunReferral: React.FC = () => {
  const [initial] = useState(() => splitReferralSource(readOnboardingSetupDraft().referralSource));
  const [category, setCategory] = useState(initial.category);
  const [detail, setDetail] = useState(initial.detail);

  useEffect(() => {
    saveOnboardingSetupDraft({ ...readOnboardingSetupDraft(), referralSource: composeReferralSource(category, detail) });
  }, [category, detail]);

  return (
    <div className="first-run-referral">
      <label htmlFor="first-run-referral" className="block mb-1 text-[12px] text-[var(--nim-text-muted)]">
        How did you hear about Nimbalyst? <span className="text-[var(--nim-text-faint)]">(optional)</span>
      </label>
      <div className="flex gap-2">
        <select
          id="first-run-referral"
          className="nim-input flex-1 min-w-0"
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setDetail('');
          }}
        >
          {REFERRAL_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        {category === 'social' && (
          <select
            aria-label="Which platform?"
            className="nim-input flex-1 min-w-0"
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
          >
            <option value="">Which platform?</option>
            {SOCIAL_MEDIA_OPTIONS.map((platform) => (
              <option key={platform} value={platform}>{platform}</option>
            ))}
          </select>
        )}
        {DETAIL_PROMPTS[category] && (
          <input
            type="text"
            aria-label={DETAIL_PROMPTS[category]}
            placeholder={DETAIL_PROMPTS[category]}
            className="nim-input flex-1 min-w-0"
            value={detail}
            onChange={(e) => setDetail(e.target.value)}
          />
        )}
      </div>
    </div>
  );
};
