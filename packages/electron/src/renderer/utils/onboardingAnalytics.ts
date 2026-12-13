import { analyticsClient } from '../analytics/track';
import type { OnboardingData } from './onboardingCompletion';

export interface OnboardingAnalyticsClient {
  capture(event: string, properties?: Record<string, unknown>): unknown;
  people: { set(properties: Record<string, unknown>): unknown };
}

/** Developer mode is preselected on the start page's setup block. */
export const DEFAULT_DEVELOPER_MODE = true;

/**
 * Referral answers arrive prefixed when the question collects a follow-up
 * ("ai:claude", "search:google"). Cohorts filter on the bare category, so the
 * prefix is split off into a separate detail property rather than shipped as
 * part of the value.
 */
function applyReferralSource(
  target: Record<string, string | boolean>,
  referralSource: string,
): void {
  const prefixes: Array<[string, string]> = [
    ['ai:', 'referral_ai_detail'],
    ['search:', 'referral_search_detail'],
    ['other:', 'referral_other_detail'],
    ['social:', 'referral_social_detail'],
  ];

  for (const [prefix, detailKey] of prefixes) {
    if (referralSource.startsWith(prefix)) {
      target.referral_source = prefix.slice(0, -1);
      target[detailKey] = referralSource.substring(prefix.length);
      return;
    }
  }

  target.referral_source = referralSource;
}

/**
 * Person properties persisted to the user profile. `referral_source` must stay
 * a raw enum value so cohorts and insights can filter it with exact match.
 */
export function buildOnboardingPersonProperties(
  data: OnboardingData,
): Record<string, string | boolean> {
  const personProperties: Record<string, string | boolean> = {
    developer_mode: data.developerMode,
  };
  if (data.referralSource) {
    applyReferralSource(personProperties, data.referralSource);
  }
  return personProperties;
}

/**
 * Properties for `onboarding_completed`. Fired for every install when its
 * first project opens, whether or not the optional question was answered, so
 * the event counts installs that reached a project rather than installs that
 * filled in a form.
 */
export function buildOnboardingCompletedProperties(
  data: OnboardingData,
): Record<string, string | boolean> {
  const eventProps: Record<string, string | boolean> = {
    developer_mode: data.developerMode,
    mode_changed_from_default: data.developerMode !== DEFAULT_DEVELOPER_MODE,
  };
  if (data.referralSource) {
    applyReferralSource(eventProps, data.referralSource);
  }
  return eventProps;
}

/**
 * Reports a finished first-run setup. Called from `persistOnboardingCompletion`
 * so every completion path reports identically.
 */
export function captureOnboardingCompletion(
  data: OnboardingData,
  client: OnboardingAnalyticsClient = analyticsClient,
): void {
  try {
    client.people.set(buildOnboardingPersonProperties(data));
    client.capture('onboarding_completed', buildOnboardingCompletedProperties(data));
    client.capture('developer_mode_changed', {
      developer_mode: data.developerMode,
      source: 'onboarding',
      is_initial: true,
    });
  } catch (error) {
    console.error('[onboarding] Failed to report onboarding analytics:', error);
  }
}
