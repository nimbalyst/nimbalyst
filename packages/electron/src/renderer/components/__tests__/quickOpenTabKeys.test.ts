// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { quickOpenTabForKey } from '../quickOpenTabKeys';

describe('quickOpenTabForKey', () => {
  const press = (key: string, code: string, shiftKey: boolean) =>
    ({ key, code, shiftKey, ctrlKey: true, metaKey: false, altKey: false });

  it.each([
    ['P', 'З', 'KeyP', true, 'commands'],
    ['p', 'з', 'KeyP', false, 'projects'],
    ['F', 'А', 'KeyF', true, 'in-files'],
    ['L', 'Д', 'KeyL', true, 'prompts'],
    ['O', 'Щ', 'KeyO', true, 'search'],
    ['D', 'В', 'KeyD', true, 'team'],
    ['o', 'щ', 'KeyO', false, 'files'],
    ['l', 'д', 'KeyL', false, 'sessions'],
  ] as const)('jumps with %s and with %s, the same key on a Russian layout', (us, russian, code, shiftKey, tab) => {
    expect(quickOpenTabForKey(press(us, code, shiftKey), false, [])).toBe(tab);
    expect(quickOpenTabForKey(press(russian, code, shiftKey), false, [])).toBe(tab);
  });

  it('jumps nowhere for a chord that is turned off', () => {
    expect(quickOpenTabForKey(press('д', 'KeyL', false), false, ['window.sessionQuickOpen'])).toBeNull();
  });
});
