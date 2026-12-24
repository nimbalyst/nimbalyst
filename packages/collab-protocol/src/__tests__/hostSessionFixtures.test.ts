// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

import {
  hostFramingMarker,
  type HostAnswerDecisionResult,
  type HostAnswerOperationStatus,
  type HostClientFrame,
  type HostDecisionSummary,
  type HostGetDecisionResult,
  type HostCreateSessionResult,
  type HostGetOperationStatusResult,
  type HostHelloResult,
  type HostAddDeviceResult,
  type HostCancelInviteResult,
  type HostCreateInviteResult,
  type HostDevice,
  type HostJoinRequest,
  type HostListDevicesResult,
  type HostRelayIdentity,
  type HostRemovedDevice,
  type HostRemoveDeviceResult,
  type HostResolveJoinResult,
  type HostSetRelayResult,
  type HostListProjectsResult,
  type HostListProvidersResult,
  type HostListQueueResult,
  type HostListSessionsResult,
  type HostRegisterProjectResult,
  type HostServerFrame,
  type HostSessionState,
  type HostStopResult,
  type HostSubmitPromptResult,
  type HostCancelPromptResult,
} from '../hostSession.js';

/**
 * Golden fixtures for host session operations (`fixtures/hostSession/`), the
 * contract a Swift or Kotlin client will decode later. Each witness spells out
 * every optional field, so a field added to one of these types without its
 * fixture fails tsc. Only what is built is fixed here, decisions for
 * `askUserQuestion` and `exitPlanMode` included; uploads and review get theirs
 * with the slice that builds them.
 */

type Exhaustive<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };
type Client<T extends HostClientFrame['type']> = Exhaustive<Extract<HostClientFrame, { type: T }>>;
type Server<T extends HostServerFrame['type']> = Exhaustive<Extract<HostServerFrame, { type: T }>>;
type Reply<R> = { type: 'reply'; reqId: string; ok: true; result: Exhaustive<R> };

const epoch = 'm:2026-12-20 21:00:00';
const question = { questions: [{ question: 'Which database?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] };
/** Renderable for this client, body inline. Between them the two cover every field. */
const openQuestion: Exhaustive<Omit<HostDecisionSummary, 'needs'>> = {
  decisionId: 'toolu_1', kind: 'askUserQuestion', title: 'DB', promptId: 'p-2', state: 'open', openedAt: 1797800000060,
  bodyBytes: 98, renderable: true, declineAvailable: true, request: question,
};
/** A kind this client did not declare: no body, decline only. */
const undeclaredPlan: Exhaustive<Omit<HostDecisionSummary, 'request'>> = {
  decisionId: 'toolu_2', kind: 'exitPlanMode', title: 'Approve the plan', promptId: 'p-2', state: 'delivering', openedAt: 1797800000070,
  bodyBytes: 4096, renderable: false, needs: ['decisionKind:exitPlanMode'], declineAvailable: true,
};
const answerIds = { sessionId: 'session-1', decisionId: 'toolu_1', answerId: 'answer-1' };
const entry = { seq: 42, createdAt: 1797800000100, source: 'claude-code', direction: 'output', content: 'Done.', metadata: { turn: 1 }, hidden: false };
const state: Exhaustive<HostSessionState> = {
  sessionId: 'session-1', epoch, bootId: 'boot_1', rev: 3, status: 'waiting',
  turn: { promptId: 'p-2', startedAt: 1797800000000 },
  queue: [{ promptId: 'p-3', queuedAt: 1797800000050 }], queueTotal: 1, decisions: [openQuestion, undeclaredPlan],
  lastTurn: { promptId: 'request:create-1', outcome: 'failed', endedAt: 1797799999000, errorCode: 'providerError', error: 'The provider exited.' },
  headSeq: 42,
};

// Keys here are 32 equal bytes, and no fingerprint is any key's: only the shape is fixed.
const adder = { key: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE', fingerprint: 'AAAA-AAAA-AAAA-AAA1', name: 'Desk' };
const device: Exhaustive<HostDevice> = {
  key: 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI', fingerprint: 'AAAA-AAAA-AAAA-AAA2', name: 'Laptop', kind: 'desktop', addedAt: 1797800000300, how: 'code', addedBy: adder,
};
const removed: Exhaustive<HostRemovedDevice> = {
  key: 'CwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCwsLCws', fingerprint: 'AAAA-AAAA-AAAA-AAAB', name: 'Old phone', kind: 'mobile', addedAt: 1797800000100, how: 'approval', addedBy: adder,
  removedAt: 1797800000200, removedBy: adder,
};
const joining: Exhaustive<HostJoinRequest> = {
  requestId: 'join-1', key: 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM', fingerprint: 'AAAA-AAAA-AAAA-AAA3', name: 'Phone', kind: 'mobile',
  requesterNonce: 'BAQEBAQEBAQEBAQEBAQEBA', hostNonce: 'BQUFBQUFBQUFBQUFBQUFBQ', expiresInMs: 299000,
};

const fixtures: Record<string, unknown> = {
  'hello.json': {
    type: 'hello', reqId: 'r1', protocol: { min: 1, max: 1 }, client: { name: 'Nimbalyst', version: '0.88.0', instanceId: 'client-1' },
    renders: { decisionKinds: ['askUserQuestion'] }, accepts: ['devices.v1'],
  } satisfies Client<'hello'>,
  'helloReply.json': {
    type: 'reply', reqId: 'r1', ok: true,
    result: {
      protocol: 1, host: { hostId: 'host_1', name: 'devbox', version: '0.1.0', bootId: 'boot_1', platform: 'linux' }, epoch,
      capabilities: ['transcript.v1', 'projects.register', 'decisions.v1', 'providers.v1'], decisionKinds: ['askUserQuestion', 'exitPlanMode'],
      providers: ['claude-code', 'openai-codex'],
      limits: { maxFrameBytes: 655360, maxOpenSessions: 8, maxPageMessages: 100, maxPageBytes: 524288 },
    },
  } satisfies Reply<HostHelloResult>,
  'protocolUnsupportedReply.json': {
    type: 'reply', reqId: 'r1', ok: false,
    error: { code: 'protocolUnsupported', message: 'Update Nimbalyst.', retry: 'never', hostRange: { min: 2, max: 2 }, action: 'updateClient' },
  },
  'notReadyReply.json': { type: 'reply', reqId: 'r0', ok: false, error: { code: 'notReady', message: 'Send hello first.', retry: 'afterState' } },
  'listProviders.json': { type: 'listProviders', reqId: 'r30' } satisfies Client<'listProviders'>,
  'listProvidersReply.json': {
    type: 'reply', reqId: 'r30', ok: true,
    result: {
      providers: [
        { provider: 'claude-code', installed: true, signIn: 'unknown', checkedAt: 1797800000200 },
        { provider: 'openai-codex', installed: true, signIn: 'notSignedIn', detail: 'Run `codex login` on devbox.', checkedAt: 1797800000200 },
      ],
    },
  } satisfies Reply<HostListProvidersResult>,
  'providerNotSignedInReply.json': {
    type: 'reply', reqId: 'r5', ok: false,
    error: { code: 'providerNotSignedIn', message: 'openai-codex is not signed in on this host.', retry: 'afterState', provider: 'openai-codex', detail: 'Run `codex login` on devbox.' },
  },
  'registerProject.json': { type: 'registerProject', reqId: 'r2', requestId: 'reg-1', path: '/home/me/app' } satisfies Client<'registerProject'>,
  'registerProjectReply.json': { type: 'reply', reqId: 'r2', ok: true, result: { projectId: 'prj_1', created: true } } satisfies Reply<HostRegisterProjectResult>,
  'listProjects.json': { type: 'listProjects', reqId: 'r3', cursor: '100' } satisfies Client<'listProjects'>,
  'listProjectsReply.json': {
    type: 'reply', reqId: 'r3', ok: true, result: { projects: [{ projectId: 'prj_1', name: 'app', path: '/home/me/app' }], nextCursor: '200' },
  } satisfies Reply<HostListProjectsResult>,
  'listSessions.json': { type: 'listSessions', reqId: 'r4', projectId: 'prj_1', limit: 50, cursor: '50' } satisfies Client<'listSessions'>,
  'listSessionsReply.json': {
    type: 'reply', reqId: 'r4', ok: true,
    result: {
      sessions: [{ sessionId: 'session-1', projectId: 'prj_1', title: 'New conversation', provider: 'claude-code', model: 'claude-code:opus', createdAt: 1797800000000, updatedAt: 1797800000100, status: 'running', openDecisions: 0, queued: 1 }],
      nextCursor: '100',
    },
  } satisfies Reply<HostListSessionsResult>,
  'createSession.json': {
    type: 'createSession', reqId: 'r5', requestId: 'create-1', epoch, projectId: 'prj_1', provider: 'claude-code', model: 'claude-code:opus', mode: 'agent',
    initialPrompt: { text: 'Summarize the README', options: { model: 'claude-code:opus', mode: 'agent', effortLevel: 'high' } },
  } satisfies Client<'createSession'>,
  'createSessionReply.json': {
    type: 'reply', reqId: 'r5', ok: true, result: { sessionId: 'session-1', created: true, initialPromptId: 'request:create-1' },
  } satisfies Reply<HostCreateSessionResult>,
  'submitPrompt.json': {
    type: 'submitPrompt', reqId: 'r6', sessionId: 'session-1', epoch, promptId: 'p-2', text: 'Now run the tests', sentAt: 1797800000000,
    options: { model: 'claude-code:sonnet', mode: 'planning', effortLevel: 'medium' },
  } satisfies Client<'submitPrompt'>,
  'submitPromptReply.json': { type: 'reply', reqId: 'r6', ok: true, result: { promptId: 'p-2', status: 'running', duplicate: true } } satisfies Reply<HostSubmitPromptResult>,
  'epochChangedReply.json': { type: 'reply', reqId: 'r6', ok: false, error: { code: 'epochChanged', message: 'The database behind this host changed. Reconnect before sending.', retry: 'never', epoch: 'm:2026-12-21 08:00:00' } },
  'cancelPrompt.json': { type: 'cancelPrompt', reqId: 'r7', sessionId: 'session-1', epoch, promptId: 'p-3' } satisfies Client<'cancelPrompt'>,
  'cancelPromptReply.json': { type: 'reply', reqId: 'r7', ok: true, result: { status: 'cancelled' } } satisfies Reply<HostCancelPromptResult>,
  'stop.json': { type: 'stop', reqId: 'r8', sessionId: 'session-1', epoch, promptId: 'p-2' } satisfies Client<'stop'>,
  'stopReply.json': { type: 'reply', reqId: 'r8', ok: true, result: { stopped: false, status: 'completed' } } satisfies Reply<HostStopResult>,
  'getOperationStatus.json': {
    type: 'getOperationStatus', reqId: 'r9', ops: [{ op: 'createSession', requestId: 'create-1' }, { op: 'submitPrompt', sessionId: 'session-1', promptId: 'p-2' }, { op: 'submitPrompt', sessionId: 'session-1', promptId: 'p-9' }],
  } satisfies Client<'getOperationStatus'>,
  'getOperationStatusReply.json': {
    type: 'reply', reqId: 'r9', ok: true,
    result: {
      results: [
        { op: 'createSession', requestId: 'create-1', recorded: true, sessionId: 'session-1', initialPromptId: 'request:create-1' },
        { op: 'submitPrompt', sessionId: 'session-1', promptId: 'p-2', recorded: true, status: 'interrupted' },
        { op: 'submitPrompt', sessionId: 'session-1', promptId: 'p-9', recorded: false },
      ],
    },
  } satisfies Reply<HostGetOperationStatusResult>,
  'getSessionState.json': { type: 'getSessionState', reqId: 'r10', sessionId: 'session-1' } satisfies Client<'getSessionState'>,
  'getSessionStateReply.json': { type: 'reply', reqId: 'r10', ok: true, result: state } satisfies Reply<HostSessionState>,
  'listQueue.json': { type: 'listQueue', reqId: 'r11', sessionId: 'session-1', cursor: '100' } satisfies Client<'listQueue'>,
  'listQueueReply.json': { type: 'reply', reqId: 'r11', ok: true, result: { queue: [{ promptId: 'p-3', queuedAt: 1797800000050 }], nextCursor: '200' } } satisfies Reply<HostListQueueResult>,
  'open.json': {
    type: 'open', reqId: 'r12', sessionId: 'session-1', have: { epoch, headSeq: 40, headCreatedAt: 1797800000000 }, limit: 100, maxBytes: 524288,
  } satisfies Client<'open'>,
  'pull.json': { type: 'pull', reqId: 'r13', sessionId: 'session-1', direction: 'newer', cursor: 40, limit: 100, maxBytes: 524288 } satisfies Client<'pull'>,
  'close.json': { type: 'close', sessionId: 'session-1' } satisfies Client<'close'>,
  'page.json': {
    type: 'page', reqId: 'r12', sessionId: 'session-1', epoch, messages: [entry],
    oldestSeq: 42, newestSeq: 42, prevSeq: 40, hasOlder: true, hasNewer: false, headSeq: 45, reset: false, state,
  } satisfies Server<'page'>,
  'pageReset.json': {
    type: 'page', reqId: 'r12', sessionId: 'session-1', epoch, messages: [entry],
    oldestSeq: 42, newestSeq: 42, prevSeq: 38, hasOlder: true, hasNewer: false, headSeq: 42, reset: true, state,
  } satisfies Server<'page'>,
  /** A newer page answering `pull`: never carries state. */
  'pagePull.json': {
    type: 'page', reqId: 'r13', sessionId: 'session-1', epoch, messages: [{ ...entry, seq: 44 }],
    oldestSeq: 44, newestSeq: 44, prevSeq: 40, hasOlder: true, hasNewer: true, headSeq: 47, reset: false,
  } satisfies Exhaustive<Omit<Extract<HostServerFrame, { type: 'page' }>, 'state'>>,
  'live.json': {
    type: 'live', sessionId: 'session-1', epoch, messages: [{ ...entry, seq: 44 }], prevSeq: 42, headSeq: 47, more: true,
  } satisfies Server<'live'>,
  /** The input row of an answer given after its turn: the host stamps its prompt id. */
  'liveAnswerPrompt.json': {
    type: 'live', sessionId: 'session-1', epoch, prevSeq: 44, headSeq: 46, more: false,
    messages: [{ seq: 46, createdAt: 1797800000200, source: 'claude-code', direction: 'input', content: '{"prompt":"You asked me: \\"Which database?\\"\\n\\nMy answer: SQLite"}', metadata: { mode: 'agent', promptId: 'decision:toolu_1' }, hidden: false }],
  } satisfies Server<'live'>,
  'unavailable.json': { type: 'unavailable', reqId: 'r12', sessionId: 'session-9', reason: 'unknownSession' } satisfies Server<'unavailable'>,
  'sessionState.json': { type: 'sessionState', state } satisfies Server<'sessionState'>,
  'paused.json': { type: 'paused', sessionId: 'session-1' } satisfies Server<'paused'>,
  'errorBadFrame.json': { type: 'error', code: 'badFrame', message: 'A line was not valid JSON.' } satisfies Server<'error'>,
  'errorBusy.json': { type: 'error', code: 'busy', message: 'More than 16 local connections.' } satisfies Server<'error'>,

  // Decisions
  'answerDecision.json': {
    type: 'answerDecision', reqId: 'r20', epoch, ...answerIds, answer: { type: 'answer', value: { answers: { 'Which database?': 'SQLite' } } },
  } satisfies Client<'answerDecision'>,
  'answerDecisionDecline.json': { type: 'answerDecision', reqId: 'r21', epoch, ...answerIds, answer: { type: 'decline' } } satisfies Client<'answerDecision'>,
  'answerDecisionReply.json': {
    type: 'reply', reqId: 'r20', ok: true, result: { outcome: 'applied', state: 'answered', decisionId: 'toolu_1', answerId: 'answer-1', duplicate: true },
  } satisfies { type: 'reply'; reqId: string; ok: true; result: Exhaustive<Extract<HostAnswerDecisionResult, { outcome: 'applied' }>> },
  'answerDecisionUnknownReply.json': {
    type: 'reply', reqId: 'r20', ok: true,
    result: { outcome: 'appliedUnknown', state: 'unknown', decisionId: 'toolu_1', answerId: 'answer-1', reason: 'Host restarted while an answer was being delivered; it may or may not have been applied', duplicate: true },
  } satisfies { type: 'reply'; reqId: string; ok: true; result: Exhaustive<Extract<HostAnswerDecisionResult, { outcome: 'appliedUnknown' }>> },
  'answerDecisionUnconfirmedReply.json': {
    type: 'reply', reqId: 'r20', ok: true, result: { outcome: 'appliedUnconfirmed', state: 'answered', decisionId: 'toolu_1', answerId: 'answer-1', reason: 'database is locked' },
  } satisfies { type: 'reply'; reqId: string; ok: true; result: Exhaustive<Extract<HostAnswerDecisionResult, { outcome: 'appliedUnconfirmed' }>> },
  'decisionClosedReply.json': {
    type: 'reply', reqId: 'r20', ok: false, error: { code: 'decisionClosed', message: 'This decision was cancelled.', retry: 'never', state: 'cancelled', reason: 'Turn ended before decision was answered' },
  } satisfies Server<'reply'>,
  'answerInFlightReply.json': {
    type: 'reply', reqId: 'r20', ok: false, error: { code: 'answerInFlight', message: 'Another answer is being delivered.', retry: 'afterState', byThisAnswer: false },
  } satisfies Server<'reply'>,
  'answerRejectedReply.json': {
    type: 'reply', reqId: 'r20', ok: false, error: { code: 'answerRejected', message: 'hostStorageFailed', retry: 'sameId', detail: 'hostStorageFailed' },
  } satisfies Server<'reply'>,
  'decisionNotFoundReply.json': {
    type: 'reply', reqId: 'r20', ok: false, error: { code: 'decisionNotFound', message: 'This session has no such decision.', retry: 'never' },
  } satisfies Server<'reply'>,
  'getDecision.json': { type: 'getDecision', reqId: 'r22', sessionId: 'session-1', decisionId: 'toolu_1' } satisfies Client<'getDecision'>,
  'getDecisionReply.json': {
    type: 'reply', reqId: 'r22', ok: true,
    result: {
      decision: {
        decisionId: 'toolu_1', sessionId: 'session-1', promptId: 'p-2', provider: 'claude-code', kind: 'askUserQuestion', title: 'DB',
        state: 'cancelled', closeReason: 'Turn ended before decision was answered', openedAt: 1797800000060, closedAt: 1797800000900, bodyBytes: 98, request: question,
      },
    },
  } satisfies Reply<HostGetDecisionResult>,
  'decisionTooLargeReply.json': {
    type: 'reply', reqId: 'r22', ok: false,
    error: { code: 'decisionTooLarge', message: 'This decision is too large to send whole; answer it from its preview.', retry: 'never', bodyBytes: 716800, limitBytes: 524288 },
  } satisfies Server<'reply'>,
  'decisionNotRenderableReply.json': {
    type: 'reply', reqId: 'r22', ok: false,
    error: { code: 'decisionNotRenderable', message: 'This client did not declare this kind of decision; it can only decline it.', retry: 'never', needs: ['decisionKind:exitPlanMode'] },
  } satisfies Server<'reply'>,
  'getOperationStatusAnswer.json': {
    type: 'getOperationStatus', reqId: 'r23', ops: [{ op: 'answerDecision', ...answerIds }],
  } satisfies Client<'getOperationStatus'>,
  'getOperationStatusAnswerReply.json': {
    type: 'reply', reqId: 'r23', ok: true,
    result: {
      results: ([
        { op: 'answerDecision', ...answerIds, outcome: 'notRecorded', decisionState: 'open' },
        { op: 'answerDecision', ...answerIds, outcome: 'inFlight', decisionState: 'delivering' },
        { op: 'answerDecision', ...answerIds, outcome: 'otherInFlight', decisionState: 'delivering' },
        { op: 'answerDecision', ...answerIds, outcome: 'applied', decisionState: 'answered' },
        { op: 'answerDecision', ...answerIds, outcome: 'appliedUnconfirmed', decisionState: 'declined' },
        { op: 'answerDecision', ...answerIds, outcome: 'unknown', decisionState: 'unknown', reason: 'Host restarted while an answer was being delivered; it may or may not have been applied' },
        { op: 'answerDecision', ...answerIds, outcome: 'closedWithoutThisAnswer', decisionState: 'interrupted', reason: 'Host restarted before this decision was answered' },
      ] satisfies HostAnswerOperationStatus[]),
    },
  } satisfies Reply<HostGetOperationStatusResult>,

  // Relay and devices
  'getRelayIdentity.json': { type: 'getRelayIdentity', reqId: 'r40' } satisfies Client<'getRelayIdentity'>,
  'getRelayIdentityReply.json': {
    type: 'reply', reqId: 'r40', ok: true,
    result: {
      hostId: 'host_1', hostName: 'devbox', noisePublicKey: 'BgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgY', fingerprint: 'AAAA-AAAA-AAAA-AAA6',
      signingPublicKey: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc', signingFingerprint: 'AAAA-AAAA-AAAA-AAA7', keyId: '08'.repeat(16), bindingSignature: `${'CQkJ'.repeat(21)}CQ`,
      relay: { on: true, origin: 'https://relay.example.test', state: 'stopped', code: 'replacedByCopy', detail: 'Another computer that has a copy of this host\'s files took its place. Stop that one, then restart this host.' } satisfies Exhaustive<HostRelayIdentity['relay']>,
    },
  } satisfies Reply<HostRelayIdentity>,
  'setRelay.json': { type: 'setRelay', reqId: 'r41', on: true, origin: 'https://relay.example.test' } satisfies Client<'setRelay'>,
  'setRelayReply.json': { type: 'reply', reqId: 'r41', ok: true, result: { relay: { on: true, origin: 'https://relay.example.test', state: 'connecting' } } } satisfies Reply<HostSetRelayResult>,
  'listDevices.json': { type: 'listDevices', reqId: 'r42' } satisfies Client<'listDevices'>,
  'listDevicesReply.json': {
    type: 'reply', reqId: 'r42', ok: true, result: { devices: [{ ...adder, kind: 'desktop', addedAt: 1797800000000, how: 'ssh', connected: true }, { ...device, connected: false }], requests: [joining], invites: 1, removed: [removed] },
  } satisfies Reply<HostListDevicesResult>,
  'addDevice.json': { type: 'addDevice', reqId: 'r43', key: device.key, name: 'Laptop', kind: 'desktop' } satisfies Client<'addDevice'>,
  'addDeviceReply.json': { type: 'reply', reqId: 'r43', ok: true, result: { device, added: true } } satisfies Reply<HostAddDeviceResult>,
  'createInvite.json': { type: 'createInvite', reqId: 'r44', requestId: 'invite-1' } satisfies Client<'createInvite'>,
  'createInviteReply.json': { type: 'reply', reqId: 'r44', ok: true, result: { token: 'CgoKCgoKCgoKCgoKCgoKCg', expiresInMs: 300000 } } satisfies Reply<HostCreateInviteResult>,
  'cancelInvite.json': { type: 'cancelInvite', reqId: 'r47', requestId: 'invite-1' } satisfies Client<'cancelInvite'>,
  'cancelInviteReply.json': { type: 'reply', reqId: 'r47', ok: true, result: { cancelled: true } } satisfies Reply<HostCancelInviteResult>,
  'resolveJoin.json': { type: 'resolveJoin', reqId: 'r45', requestId: 'join-1', allow: true } satisfies Client<'resolveJoin'>,
  'resolveJoinReply.json': { type: 'reply', reqId: 'r45', ok: true, result: { outcome: 'approved' } } satisfies Reply<HostResolveJoinResult>,
  'removeDevice.json': { type: 'removeDevice', reqId: 'r46', key: device.key, addedAt: 1797800000300 } satisfies Client<'removeDevice'>,
  'removeDeviceReply.json': { type: 'reply', reqId: 'r46', ok: true, result: { removed: true } } satisfies Reply<HostRemoveDeviceResult>,
  'notPermittedReply.json': {
    type: 'reply', reqId: 'r43', ok: false, error: { code: 'notPermitted', message: 'This can only be done on the host itself or over SSH.', retry: 'never' },
  } satisfies Server<'reply'>,
  'devicesChangedAdded.json': { type: 'devicesChanged', reason: 'added', device } satisfies Omit<Server<'devicesChanged'>, 'request' | 'outcome' | 'by'>,
  'devicesChangedRemoved.json': { type: 'devicesChanged', reason: 'removed', device, by: adder } satisfies Omit<Server<'devicesChanged'>, 'request' | 'outcome'>,
  'devicesChangedJoinRequested.json': { type: 'devicesChanged', reason: 'joinRequested', request: joining } satisfies Omit<Server<'devicesChanged'>, 'device' | 'outcome' | 'by'>,
  'devicesChangedJoinResolved.json': { type: 'devicesChanged', reason: 'joinResolved', request: joining, outcome: 'denied' } satisfies Omit<Server<'devicesChanged'>, 'device' | 'by'>,
};

const fixtureDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../fixtures/hostSession');

it('binds every host session fixture file to its typed witness', () => {
  expect(readdirSync(fixtureDir).filter((file) => file.endsWith('.json')).sort()).toEqual(Object.keys(fixtures).sort());
  for (const [file, witness] of Object.entries(fixtures)) {
    expect(JSON.parse(readFileSync(resolve(fixtureDir, file), 'utf8')), file).toEqual(witness);
  }
});

it('fixes the framing marker line', () => {
  expect(readFileSync(resolve(fixtureDir, 'framingMarker.txt'), 'utf8')).toBe(hostFramingMarker(1));
  expect(hostFramingMarker(1)).toBe('nimbalyst-host framing=1\n');
});
