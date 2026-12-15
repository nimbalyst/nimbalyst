// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { remoteDebuggingPort } from '../remoteDebuggingPort';

describe('remoteDebuggingPort', () => {
  it('opens the default port in development builds', () => {
    expect(remoteDebuggingPort({ isPackaged: false, env: {} })).toBe('9222');
  });

  it('uses NIMBALYST_CDP_PORT in development builds', () => {
    expect(remoteDebuggingPort({ isPackaged: false, env: { NIMBALYST_CDP_PORT: '9333' } })).toBe('9333');
  });

  it('keeps the port closed in packaged builds', () => {
    expect(remoteDebuggingPort({ isPackaged: true, env: {} })).toBeUndefined();
  });

  it('opens the port in packaged builds only when NIMBALYST_CDP_PORT asks for it', () => {
    expect(remoteDebuggingPort({ isPackaged: true, env: { NIMBALYST_CDP_PORT: '0' } })).toBe('0');
  });
});
