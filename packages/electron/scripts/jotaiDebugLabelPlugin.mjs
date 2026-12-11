/**
 * Name module-level Jotai atoms in dev (`fooAtom.debugLabel = 'fooAtom'`) without Babel.
 *
 * The render profiler and the Developer Dashboard's AtomFamily tab read
 * `debugLabel`. `jotai/babel/plugin-debug-label` set it, but configuring any
 * Babel plugin makes @vitejs/plugin-react run Babel on every .ts file as well
 * as every .tsx (its skip check only passes when no plugins are configured).
 * A cold renderer transform of 3,220 modules took 34-35s with it and 22-22.5s
 * without (NIM-7867), and that time is all spent before the first window paints.
 *
 * This finds top-level declarations with a regex and appends one guarded
 * assignment per atom at the end of the module. Appending moves no code, so the
 * existing sourcemap stays valid. Only top-level declarations (no indentation)
 * are labeled: an atom declared inside a function is out of scope at module end.
 * Each assignment is wrapped in try so a frozen atom or a false match cannot
 * break the module.
 */

// Same creator names the Babel plugin recognizes.
const ATOM_CREATORS = [
  'atom', 'atomFamily', 'atomWithDefault', 'atomWithObservable', 'atomWithReducer',
  'atomWithReset', 'atomWithStorage', 'freezeAtom', 'loadable', 'selectAtom',
  'splitAtom', 'unwrap', 'atomWithMachine', 'atomWithImmer', 'atomWithProxy',
  'atomWithQuery', 'atomWithMutation', 'atomWithSubscription', 'atomWithStore',
  'atomWithHash', 'atomWithLocation', 'focusAtom', 'atomWithValidate', 'validateAtoms',
  'atomWithCache', 'atomWithRecoilValue',
];

const DECLARATION = new RegExp(
  String.raw`^(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)[^=\n]*=[ \t\r\n]*(?:[A-Za-z_$][\w$]*\.)?(?:${ATOM_CREATORS.join('|')})[ \t]*[<(]`,
  'gm',
);

const SCRIPT_ID = /\.[cm]?[jt]sx?$/;

/** Returns the code with labels appended, or null when there is nothing to label. */
export function addAtomDebugLabels(code) {
  if (!code.includes('tom')) return null;
  const names = new Set();
  for (const match of code.matchAll(DECLARATION)) names.add(match[1]);
  if (names.size === 0) return null;
  const labels = [...names]
    .map((name) => `try { ${name}.debugLabel = '${name}'; } catch {}`)
    .join('\n');
  return `${code}\n${labels}\n`;
}

export function jotaiDebugLabelPlugin() {
  return {
    name: 'nimbalyst-jotai-debug-label',
    enforce: 'pre',
    transform(code, id) {
      const file = id.split('?')[0];
      if (file.includes('/node_modules/') || !SCRIPT_ID.test(file)) return null;
      const labeled = addAtomDebugLabels(code);
      return labeled === null ? null : { code: labeled, map: null };
    },
  };
}
