import assert from 'node:assert/strict';
import test from 'node:test';
import { addAtomDebugLabels, jotaiDebugLabelPlugin } from '../jotaiDebugLabelPlugin.mjs';

// Evaluate transformed module code with stub atom creators and return the
// module-scope bindings the test names, so assertions read the labels the
// running module would actually carry.
function run(code, names) {
  const atom = (v) => ({ init: v });
  const atomFamily = (fn) => (param) => fn(param);
  const freezeAtom = (a) => Object.freeze(a);
  const body = `${code.replace(/^export /gm, '')}\nreturn { ${names.join(', ')} };`;
  return new Function('atom', 'atomFamily', 'freezeAtom', `"use strict";\n${body}`)(atom, atomFamily, freezeAtom);
}

test('labels top-level atom and atomFamily declarations with their binding names', () => {
  const src = [
    "export const countAtom = atom(0);",
    "const sessionFamily = atomFamily((id) => atom(id));",
    "let draftAtom =",
    "  atom('x');",
  ].join('\n');
  const out = addAtomDebugLabels(src);
  const { countAtom, sessionFamily, draftAtom } = run(out, ['countAtom', 'sessionFamily', 'draftAtom']);
  assert.equal(countAtom.debugLabel, 'countAtom');
  assert.equal(sessionFamily.debugLabel, 'sessionFamily');
  assert.equal(draftAtom.debugLabel, 'draftAtom');
});

test('leaves atoms declared inside functions alone and never references them at module scope', () => {
  const src = [
    'export function make() {',
    '  const innerAtom = atom(1);',
    '  return innerAtom;',
    '}',
  ].join('\n');
  const out = addAtomDebugLabels(src);
  assert.equal(out, null);
  const { make } = run(src, ['make']);
  assert.equal(make().debugLabel, undefined);
});

test('a frozen atom does not make the module throw', () => {
  const src = 'export const frozenAtom = freezeAtom(atom(0));';
  const out = addAtomDebugLabels(src);
  assert.doesNotThrow(() => run(out, ['frozenAtom']));
});

test('TypeScript generics and annotations still match', () => {
  const src = [
    'export const typedAtom = atom<Map<string, number>>(new Map());',
    'export const annotatedAtom: PrimitiveAtom<number> = atom(0);',
  ].join('\n');
  const out = addAtomDebugLabels(src);
  const labels = [...out.matchAll(/(\w+)\.debugLabel = '(\w+)'/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(labels, [['typedAtom', 'typedAtom'], ['annotatedAtom', 'annotatedAtom']]);
});

test('files with no atom declarations are returned untouched', () => {
  assert.equal(addAtomDebugLabels('export const atomicity = 3;\nexport const x = atomize(1);'), null);
});

test('plugin skips node_modules and non-script ids', () => {
  const plugin = jotaiDebugLabelPlugin();
  const code = 'export const aAtom = atom(0);';
  assert.equal(plugin.transform(code, '/repo/node_modules/jotai/esm/vanilla.mjs'), null);
  assert.equal(plugin.transform(code, '/repo/src/index.css'), null);
  const result = plugin.transform(code, '/repo/src/store/a.ts?v=123');
  assert.equal(result.map, null);
  assert.match(result.code, /aAtom\.debugLabel = 'aAtom'/);
});
