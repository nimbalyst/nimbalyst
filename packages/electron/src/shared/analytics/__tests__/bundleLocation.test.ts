// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { bundleLocation, safeErrorCode, safeErrorName } from '../bundleLocation';
import { extensionFailureProperties } from '../extensionFailure';

const RENDERER = 'file:///Applications/Nimbalyst.app/Contents/Resources/app.asar/out/renderer/assets/index-BDMp3mi4.js:17380:21';

describe('bundleLocation', () => {
  it('names our bundle without its hash, on macOS and Windows', () => {
    expect(bundleLocation(`TypeError: x\n    at foo (${RENDERER})`)).toEqual({ errorSource: 'renderer/index', errorLine: 17380, errorColumn: 21 });
    expect(bundleLocation('Error: x\n    at C:\\Users\\jane\\AppData\\Local\\Programs\\nimbalyst\\resources\\app.asar\\out\\main\\index.js:10:5'))
      .toEqual({ errorSource: 'main/index', errorLine: 10, errorColumn: 5 });
  });

  it('skips frames that are not ours and never names their files', () => {
    const external = '    at run (file:///Users/jane/.nimbalyst/extensions/secret-project/out/main/index.js:1:2)';
    expect(bundleLocation(`Error: x\n${external}`)).toEqual({ errorSource: 'external' });
    expect(bundleLocation(`Error: x\n${external}\n    at foo (${RENDERER})`).errorSource).toBe('renderer/index');
    expect(bundleLocation(undefined)).toEqual({ errorSource: 'unknown' });
  });
});

it('keeps only standard error names and codes', () => {
  expect(safeErrorName(new TypeError('x'))).toBe('TypeError');
  expect(safeErrorName(Object.assign(new Error('x'), { name: 'AcmeSecretError' }))).toBe('other');
  expect(safeErrorCode({ code: 'ENOENT' })).toBe('ENOENT');
  expect(safeErrorCode({ code: '/Users/jane' })).toBe('none');
});

it('hides third-party extension ids', () => {
  const base = { runtime: 'renderer', phase: 'start', error: 'Main module not found' } as const;
  expect(extensionFailureProperties({ ...base, extensionId: 'com.nimbalyst.git' }).extensionId).toBe('com.nimbalyst.git');
  expect(extensionFailureProperties({ ...base, extensionId: 'com.acme.secret' }).extensionId).toBe('third_party');
});
