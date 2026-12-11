#!/usr/bin/env node
/**
 * Keeps the Electron main process off the `@nimbalyst/runtime` and
 * `@nimbalyst/extension-sdk` package barrels in unit tests.
 *
 * The production main bundle aliases both bare specifiers to narrow
 * `electronMain.ts` entries (see electron.vite.config.ts), but vitest resolves
 * them to the full barrels, which load Lexical, the editor plugins, and the
 * transcript UI. In the 2026-12-04 pre-push run, 143 test files paid about
 * 2.3s each to load the runtime barrel, 81 of them under `src/main`, all
 * through a handful of value imports such as `AISessionsRepository` from the
 * bare specifier, and through `effectiveModulePermissions` from the SDK barrel
 * (whose `documentPath.ts` re-exports a runtime hook).
 *
 * Main code imports values from deep paths instead
 * (`@nimbalyst/runtime/storage/repositories/AISessionsRepository`,
 * `@nimbalyst/extension-sdk/electronMain`). Type-only imports of the barrels
 * are fine: they are erased before anything loads.
 *
 * This walks the static and dynamic value-import closure of every non-test
 * file under `src/main` and `src/preload`, resolving specifiers the way the
 * root vitest config does, and fails if the closure reaches either barrel.
 * The chain is printed so the offending edge is obvious.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const pkg = (p) => path.join(repoRoot, 'packages', p);

export const SCAN_ROOTS = ['packages/electron/src/main', 'packages/electron/src/preload'];

export const FORBIDDEN_BARRELS = [
  'packages/runtime/src/index.ts',
  'packages/extension-sdk/src/index.ts',
];

// Mirrors the workspace aliases in the root vitest.config.ts. Order matters:
// the more specific entries come first, as they do there.
const ALIASES = [
  [/^@nimbalyst\/tracker-engine/, pkg('tracker-engine/src')],
  [/^@nimbalyst\/tracker-schema/, pkg('tracker-schema/src')],
  [/^@nimbalyst\/tracker-core/, pkg('tracker-core/src')],
  [/^@nimbalyst\/local-wiki$/, pkg('local-wiki/src/index.ts')],
  [/^@nimbalyst\/local-wiki\/browser$/, pkg('local-wiki/src/browser.ts')],
  [/^@nimbalyst\/collab-protocol/, pkg('collab-protocol/src')],
  [/^@nimbalyst\/runtime/, pkg('runtime/src')],
  [/^@nimbalyst\/extension-sdk\/file-tree$/, pkg('extension-sdk/src/fileDirectoryTree.ts')],
  [/^@nimbalyst\/extension-sdk\/file-mask$/, pkg('extension-sdk/src/fileMask.ts')],
  [/^@nimbalyst\/extension-sdk\/git-operation-log$/, pkg('extension-sdk/src/gitOperationLog.ts')],
  [/^@nimbalyst\/extension-sdk/, pkg('extension-sdk/src')],
];

const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

function resolveFile(base) {
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    try {
      if (statSync(candidate).isFile()) return path.normalize(candidate);
    } catch {
      // try the next extension
    }
  }
  // `./foo.js` written for a `./foo.ts` source.
  if (/\.[cm]?js$/.test(base)) return resolveFile(base.replace(/\.[cm]?js$/, ''));
  return null;
}

/** Resolves a specifier to a workspace source file, or null for anything external. */
export function resolveSpecifier(specifier, fromFile) {
  if (specifier.startsWith('.')) return resolveFile(path.resolve(path.dirname(fromFile), specifier));
  for (const [pattern, replacement] of ALIASES) {
    if (pattern.test(specifier)) return resolveFile(specifier.replace(pattern, replacement));
  }
  return null;
}

const allTypeOnly = (elements) => elements.length > 0 && elements.every((element) => element.isTypeOnly);

/** Specifiers this source loads at runtime: value imports/exports, `import()`, `require()`. */
export function valueSpecifiers(source, fileName = 'file.ts') {
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const specifiers = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const bindings = clause?.namedBindings;
      if (clause && !clause.name && bindings && ts.isNamedImports(bindings) && allTypeOnly(bindings.elements)) continue;
      specifiers.push(statement.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      if (statement.isTypeOnly) continue;
      const clause = statement.exportClause;
      if (clause && ts.isNamedExports(clause) && allTypeOnly(clause.elements)) continue;
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const argument = node.arguments[0];
      if ((isDynamicImport || isRequire) && argument
        && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))) {
        specifiers.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function listSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // testSupport holds test-only helpers that shipped code never imports.
      if (entry.name === '__tests__' || entry.name === 'testSupport' || entry.name === 'node_modules') continue;
      out.push(...listSourceFiles(full));
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Walks the closure from `roots` and returns one import chain per forbidden
 * barrel reached (repo-relative paths, root first).
 */
export function findBarrelChains(roots, forbidden = FORBIDDEN_BARRELS) {
  const parent = new Map(roots.map((root) => [root, null]));
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift();
    let specifiers;
    try {
      specifiers = valueSpecifiers(readFileSync(file, 'utf8'), file);
    } catch {
      continue;
    }
    for (const specifier of specifiers) {
      const resolved = resolveSpecifier(specifier, file);
      if (resolved && !parent.has(resolved)) {
        parent.set(resolved, file);
        queue.push(resolved);
      }
    }
  }
  const chains = [];
  for (const barrel of forbidden) {
    const target = path.join(repoRoot, barrel);
    if (!parent.has(target)) continue;
    const chain = [];
    for (let file = target; file; file = parent.get(file)) chain.unshift(path.relative(repoRoot, file));
    chains.push({ barrel, chain });
  }
  return { chains, closureSize: parent.size };
}

export function checkMainRuntimeBarrel() {
  const roots = SCAN_ROOTS.flatMap((root) => listSourceFiles(path.join(repoRoot, root)));
  return { roots: roots.length, ...findBarrelChains(roots) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { roots, chains, closureSize } = checkMainRuntimeBarrel();
  if (chains.length > 0) {
    for (const { barrel, chain } of chains) {
      console.error(`[main-runtime-barrel] main reaches ${barrel}:\n  ${chain.join('\n  -> ')}`);
    }
    console.error(
      '[main-runtime-barrel] Import the value from its deep path '
      + '(e.g. @nimbalyst/runtime/storage/repositories/AISessionsRepository or '
      + '@nimbalyst/extension-sdk/electronMain), or make the import `import type`.',
    );
    process.exitCode = 1;
  } else {
    console.log(`[main-runtime-barrel] ${roots} main/preload files, closure ${closureSize} files, no package barrel.`);
  }
}
