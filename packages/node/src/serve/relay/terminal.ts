/**
 * What `nimbalyst-node link` and `relay` say to the running host over its own
 * socket. Both ends are this package, so this is not part of the
 * protocol clients speak: no capability announces it, a pipe that came through
 * the relay is refused, and it may change with any version.
 */

import type { HostListDevicesResult, HostRelayStatus } from '@nimbalyst/collab-protocol';

/** Reply: `LinkStarted`. The link ends with the connection that started it. */
export interface StartLinkRequest {
  type: 'startLink';
  origin?: string;
  /** What this host is called on other computers from now on. */
  name?: string;
  /** Let in whoever has the code, with no question. */
  admitWithoutAsking: boolean;
  timeoutMs: number;
}
export interface LinkStarted {
  code: string;
  hostName: string;
  fingerprint: string;
  expiresInMs: number;
}
/** Reply once everything the answer leads to is done. */
export interface AnswerLinkRequest { type: 'answerLink'; requestId: string; allow: boolean }
export interface CancelLinkRequest { type: 'cancelLink' }
/** Reply: `RelayResetDone`. */
export interface ResetRelayRequest { type: 'resetRelay' }
export interface RelayResetDone {
  fingerprint: string;
  /** `failed`: the relay could not be told, so the old enrollment is still in the account. `none`: there was nothing to tell it. */
  unenrolled: 'done' | 'failed' | 'none';
}

/** Reply: `RelayStatusReport`. Changes nothing on the host, on disk or off it. */
export interface RelayStatusRequest { type: 'relayStatus' }
export interface RelayStatusReport {
  /** Nobody has linked this host, or so much as asked for its keys. */
  untouched: boolean;
  /** Why the relay is not used, whatever the setting says. */
  problem?: string;
  /** Absent when `relay.json` cannot be read. */
  relay?: HostRelayStatus;
  /** Absent when there are no keys, or none that can be read. */
  fingerprint?: string;
  /** Both absent when `relay-devices.json` cannot be read. */
  devices?: HostListDevicesResult['devices'];
  requests?: HostListDevicesResult['requests'];
}

export type TerminalRequest = StartLinkRequest | AnswerLinkRequest | CancelLinkRequest | ResetRelayRequest | RelayStatusRequest;

/** A device with the code is there and waits for the person at the terminal. */
export interface LinkRequestFrame { type: 'linkRequest'; requestId: string; name: string; fingerprint: string; kind: 'desktop' | 'mobile' }
export interface LinkRequestGoneFrame { type: 'linkRequestGone'; requestId: string }
export type LinkOutcome = 'linked' | 'denied' | 'expired' | 'cancelled' | 'failed';
export interface LinkEndedFrame {
  type: 'linkEnded';
  outcome: LinkOutcome;
  /** With `linked`. */
  device?: { name: string; fingerprint: string };
  /** With `failed`. For a person. */
  detail?: string;
  /** Without `linked`: the relay confirmed that no enrollment is left. */
  unenrolled?: boolean;
}
export type TerminalFrame = LinkRequestFrame | LinkRequestGoneFrame | LinkEndedFrame;
