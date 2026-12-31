// afterPack.js - Post-packaging hook
// Prunes unused platform binaries to reduce app size, then validates that
// every dynamically-imported SDK and every spawnable native binary actually
// resolves from inside the packaged tree. The validator catches the failure
// class where the build is green but the feature is broken in production
// because the SDK's package.json/exports map is missing or unresolvable --
// something the pre-pack input validation cannot detect.

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { relocateClaudeRuntime } = require('./claude-runtime.js');
const { unbundleAgents } = require('./on-demand-agents.js');
const { validatePackagedTutorialProject } = require('./validate-extra-resources.js');
const { findUnresolvedDependencies } = require('./packaged-dependency-check.js');
const { UTILITY_PROCESS_ENTRIES, findMissingUtilityEntries } = require('./packaged-utility-entries.js');

exports.default = async function(context) {
  const { appOutDir, packager } = context;

  const { Arch } = require('builder-util');
  const archNum = context.arch ?? packager.arch;
  const arch = archNum != null ? Arch[archNum] : process.arch;
  // Map electron-builder platform names to Node.js platform names
  const platformMap = { mac: 'darwin', windows: 'win32', linux: 'linux' };
  const platformName = platformMap[packager.platform.name] || packager.platform.name;

  // Find the resources dir - path varies by platform
  const resourcesDir = packager.platform.name === 'mac'
    ? path.join(appOutDir, `${packager.appInfo.productName}.app`, 'Contents/Resources')
    : path.join(appOutDir, 'resources');

  // Prune unused platform binaries from claude-agent-sdk vendor/ripgrep directory
  // The SDK vendors ripgrep binaries for all 6 platform/arch combos (~61MB total).
  // We only need the one matching the build target.
  const keepDir = `${arch}-${platformName}`;
  const vendorRipgrepDir = path.join(resourcesDir, 'app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk/vendor/ripgrep');

  if (fs.existsSync(vendorRipgrepDir)) {
    const entries = fs.readdirSync(vendorRipgrepDir, { withFileTypes: true });
    let removedCount = 0;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== keepDir) {
        fs.rmSync(path.join(vendorRipgrepDir, entry.name), { recursive: true });
        removedCount++;
      }
    }
    console.log(`AfterPack: Pruned ${removedCount} unused ripgrep platform dirs (kept ${keepDir})`);
  }

  // Prune non-target-platform SDK native binary packages.
  // npm installs all optional deps; we only need the one for the build target.
  // Each platform binary is ~200-245MB, so removing the others saves significant space.
  const targetPlatformPackage = `claude-agent-sdk-${platformName}-${arch}`;
  const unpackedNodeModules = path.join(resourcesDir, 'app.asar.unpacked/node_modules/@anthropic-ai');

  if (fs.existsSync(unpackedNodeModules)) {
    const entries = fs.readdirSync(unpackedNodeModules, { withFileTypes: true });
    let removedCount = 0;
    let removedSize = 0;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('claude-agent-sdk-') && entry.name !== targetPlatformPackage) {
        const dirPath = path.join(unpackedNodeModules, entry.name);
        const dirSize = getDirSize(dirPath);
        fs.rmSync(dirPath, { recursive: true });
        removedCount++;
        removedSize += dirSize;
      }
    }
    if (removedCount > 0) {
      console.log(`AfterPack: Pruned ${removedCount} non-target SDK platform packages (kept ${targetPlatformPackage}, saved ${Math.round(removedSize / 1024 / 1024)}MB)`);
    }
  }

  // Also check the asar files list for platform packages
  const asarNodeModules = path.join(resourcesDir, 'app/node_modules/@anthropic-ai');
  if (fs.existsSync(asarNodeModules)) {
    const entries = fs.readdirSync(asarNodeModules, { withFileTypes: true });
    let removedCount = 0;
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('claude-agent-sdk-') && entry.name !== targetPlatformPackage) {
        fs.rmSync(path.join(asarNodeModules, entry.name), { recursive: true });
        removedCount++;
      }
    }
    if (removedCount > 0) {
      console.log(`AfterPack: Pruned ${removedCount} non-target SDK platform packages from asar`);
    }
  }

  relocateClaudeRuntime(resourcesDir, platformName, arch);

  pruneSqlitePrebuilds(resourcesDir, platformName, arch);
  pruneNodePtyPrebuilds(resourcesDir, platformName, arch);
  pruneOnnxRuntimeBinaries(resourcesDir, platformName, arch);

  // Ensure node-pty's `spawn-helper` is executable in the packaged tree.
  // node-pty ships via extraResources to resources/node-pty; the macOS/Linux
  // PTY path execs prebuilds/<platform-arch>/spawn-helper, and the copy into
  // the app bundle can drop the execute bit -> runtime `posix_spawnp failed`
  // and the genuine `claude` CLI terminal never starts. chmod it back here.
  // (Windows uses conpty/winpty and has no spawn-helper.)
  if (platformName === 'darwin' || platformName === 'linux') {
    const prebuildsDir = path.join(resourcesDir, 'node-pty/prebuilds');
    let fixedCount = 0;
    if (fs.existsSync(prebuildsDir)) {
      for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const helper = path.join(prebuildsDir, entry.name, 'spawn-helper');
        if (fs.existsSync(helper)) {
          fs.chmodSync(helper, 0o755);
          fixedCount++;
        }
      }
    }
    console.log(`AfterPack: ensured execute bit on ${fixedCount} node-pty spawn-helper binary(ies)`);
  }

  // Validate the packaged tree by exercising real ESM `import()` against
  // app.asar.unpacked/node_modules and verifying every native binary is
  // present + executable. Fails the build on any miss -- this is the gate
  // that catches the "build green, feature broken" failure class.
  const packagedAppPath = packager.platform.name === 'mac'
    ? path.join(appOutDir, `${packager.appInfo.productName}.app`)
    : appOutDir;

  // Pass the target platform/arch explicitly. The validator otherwise has
  // to guess from appOutDir, which silently falls back to the host arch
  // when electron-builder uses an unsuffixed output dir (e.g. release/mac/
  // for the default x64 mac build on an arm64 runner). That false negative
  // is exactly what `afterPack` already knows authoritatively from context.
  console.log(`AfterPack: Validating packaged SDKs at ${packagedAppPath} (${platformName}-${arch})`);
  const validatorScript = path.join(__dirname, 'validate-packaged-sdks.js');
  const result = spawnSync(
    process.execPath,
    [validatorScript, packagedAppPath, '--platform', platformName, '--arch', arch],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    throw new Error(
      `AfterPack: validate-packaged-sdks reported missing runtime dependencies in the packaged app. ` +
      `The build cannot continue -- shipping it would produce a broken release. See output above.`,
    );
  }

  // Every module in app.asar must find the dependencies it declares. The SDK
  // and native-binary checks above do not load the electron-store chain, so a
  // collector packaging the wrong version of a transitive dep passed them.
  // Required here, not at module load: the Windows ARM64 signing job loads this
  // config through npx without installing dependencies.
  const asar = require('@electron/asar');
  const appAsar = path.join(resourcesDir, 'app.asar');
  const asarFiles = asar.listPackage(appAsar);
  const unresolved = findUnresolvedDependencies(asarFiles, (file) => {
    try {
      return JSON.parse(asar.extractFile(appAsar, file.replace(/^[\\/]/, '')).toString('utf8'));
    } catch {
      return null;
    }
  });
  if (unresolved.length > 0) {
    throw new Error(`AfterPack: packaged modules cannot resolve their dependencies:\n  ${unresolved.join('\n  ')}`);
  }
  console.log('AfterPack: every packaged module resolves its declared dependencies');

  // utilityProcess.fork targets are loaded by path at runtime, so a missing one
  // fails nowhere else: main just keeps doing that work itself.
  const missingUtilityEntries = findMissingUtilityEntries(
    asarFiles,
    (file) => asar.extractFile(appAsar, file.split('/').join(path.sep)).toString('utf8'),
  );
  if (missingUtilityEntries.length > 0) {
    throw new Error(`AfterPack: utility-process entries missing from app.asar:\n  ${missingUtilityEntries.join('\n  ')}`);
  }
  console.log(`AfterPack: utility-process entries packaged (${UTILITY_PROCESS_ENTRIES.join(', ')})`);

  // Validate that the built-in extensions actually landed in the packaged
  // tree. electron-builder's extraResources copy of packages/extensions is
  // filter-driven and can silently produce NOTHING (e.g. the minimatch 10.2.3
  // regression where `**/`-prefixed globs stopped partial-matching top-level
  // dirs, so every extension dir was pruned). That shipped ~2.5 months of
  // releases with zero bundled extensions. Assert the output here so it fails
  // the build instead of silently shipping.
  validateBundledExtensions(resourcesDir);
  validatePackagedTutorialProject(resourcesDir);
  validatePackagedRipgrep(resourcesDir, platformName, arch);

  // Last, because the checks above expect the agent binaries.
  if (process.env.NIMBALYST_ON_DEMAND_AGENTS === '1') {
    unbundleAgents(resourcesDir, platformName, arch);
    console.log('AfterPack: removed the Claude and Codex binaries; the app downloads them on demand');
  }

  console.log('AfterPack: Complete');
};

// Names of the better-sqlite3 prebuilds that `lib/binding.js#getPrebuildPath()`
// can resolve at runtime for a given build target. Linux picks linuxmusl-* when
// glibc is absent, so both variants must survive; a universal mac build
// resolves by `process.arch` at runtime and needs both slices.
exports.prebuildsForTarget = prebuildsForTarget;
function prebuildsForTarget(platformName, arch) {
  const keep = new Set(
    arch === 'universal'
      ? [`${platformName}-x64.node`, `${platformName}-arm64.node`]
      : [`${platformName}-${arch}.node`],
  );
  if (platformName === 'linux') {
    for (const name of [...keep]) keep.add(name.replace(/^linux-/, 'linuxmusl-'));
  }
  return keep;
}

// Prune non-target better-sqlite3 prebuilds from the packaged tree.
// v13 ships N-API prebuilds for all 8 platform/arch combos (~16MB) instead of
// the single node-gyp binary v12 built, and the extraResources copy takes the
// whole package -- so without this a mac DMG carries the Windows and Linux
// .node files too. Returns a summary for logging/testing.
exports.pruneSqlitePrebuilds = pruneSqlitePrebuilds;
function pruneSqlitePrebuilds(resourcesDir, platformName, arch) {
  const prebuildsDir = path.join(resourcesDir, 'node_modules/better-sqlite3/prebuilds');
  const keep = prebuildsForTarget(platformName, arch);
  if (!fs.existsSync(prebuildsDir)) {
    return { removedCount: 0, keptCount: 0, removedSize: 0, skipped: true };
  }

  let removedCount = 0;
  let removedSize = 0;
  let keptCount = 0;
  for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.node')) continue;
    if (keep.has(entry.name)) {
      keptCount++;
      continue;
    }
    const filePath = path.join(prebuildsDir, entry.name);
    removedSize += fs.statSync(filePath).size;
    fs.rmSync(filePath);
    removedCount++;
  }

  // A zero-kept prune means we just deleted the binary the app needs to boot
  // -- unless this target is source-built, where lib/binding.js falls back to
  // build/Release. Fail loudly rather than ship an app whose database won't
  // open (e.g. because a better-sqlite3 bump renamed the prebuilds).
  const legacyBinary = path.join(
    resourcesDir, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node',
  );
  if (keptCount === 0 && !fs.existsSync(legacyBinary)) {
    throw new Error(
      `AfterPack: pruned every better-sqlite3 prebuild in ${prebuildsDir} -- none matched the ` +
      `build target (${[...keep].join(', ')}) and there is no source-built fallback at ` +
      `${legacyBinary}. The packaged app would fail to open its database. Check that the ` +
      `better-sqlite3 prebuild naming still matches lib/binding.js#getPrebuildPath.`,
    );
  }

  console.log(
    `AfterPack: Pruned ${removedCount} non-target better-sqlite3 prebuilds ` +
    `(kept ${[...keep].join(', ')}, saved ${Math.round(removedSize / 1024 / 1024)}MB)`,
  );
  return { removedCount, keptCount, removedSize, skipped: false };
}

// Prune non-target node-pty prebuilds from the packaged tree.
// node-pty ships prebuilds for darwin-{arm64,x64} and win32-{arm64,x64}, and
// the extraResources copy takes the whole package -- so a Windows build also
// carried the Mach-O pty.node files and a mac build carried the PE ones.
// Beyond the dead weight, the foreign binaries broke the release workflow's
// recursive Authenticode sweep (a Mach-O file can never carry a Windows
// signature), which killed the v0.72.0 build after its tag was already
// pushed. Linux has no prebuild dir -- CI source-builds it into build/Release
// -- so a zero-kept prune is only fatal when that fallback is missing too.
exports.pruneNodePtyPrebuilds = pruneNodePtyPrebuilds;
function pruneNodePtyPrebuilds(resourcesDir, platformName, arch) {
  const prebuildsDir = path.join(resourcesDir, 'node-pty/prebuilds');
  const keep = new Set(
    arch === 'universal'
      ? [`${platformName}-x64`, `${platformName}-arm64`]
      : [`${platformName}-${arch}`],
  );
  if (!fs.existsSync(prebuildsDir)) {
    return { removedCount: 0, keptCount: 0, removedSize: 0, skipped: true };
  }

  let removedCount = 0;
  let removedSize = 0;
  let keptCount = 0;
  for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (keep.has(entry.name)) {
      keptCount++;
      continue;
    }
    const dirPath = path.join(prebuildsDir, entry.name);
    removedSize += getDirSize(dirPath);
    fs.rmSync(dirPath, { recursive: true });
    removedCount++;
  }

  const sourceBuilt = path.join(resourcesDir, 'node-pty/build/Release/pty.node');
  if (keptCount === 0 && !fs.existsSync(sourceBuilt)) {
    throw new Error(
      `AfterPack: pruned every node-pty prebuild in ${prebuildsDir} -- none matched the build ` +
      `target (${[...keep].join(', ')}) and there is no source-built fallback at ${sourceBuilt}. ` +
      `The packaged app could not start a terminal. Check that node-pty's prebuild dir naming ` +
      `still matches <process.platform>-<process.arch>.`,
    );
  }

  console.log(
    `AfterPack: Pruned ${removedCount} non-target node-pty prebuilds ` +
    `(kept ${[...keep].join(', ')}, saved ${Math.round(removedSize / 1024 / 1024)}MB)`,
  );
  return { removedCount, keptCount, removedSize, skipped: false };
}

// @huggingface/transformers loads onnxruntime-node from Resources/node_modules.
// The npm package carries native runtimes for every supported target (~200 MB),
// so retain only the build target while failing closed if its binary is absent.
exports.pruneOnnxRuntimeBinaries = pruneOnnxRuntimeBinaries;
function pruneOnnxRuntimeBinaries(resourcesDir, platformName, arch) {
  const napiDir = path.join(resourcesDir, 'node_modules/onnxruntime-node/bin/napi-v3');
  if (!fs.existsSync(napiDir)) {
    return { removedCount: 0, keptCount: 0, removedSize: 0, skipped: true };
  }

  const keepArchitectures = arch === 'universal' ? new Set(['x64', 'arm64']) : new Set([arch]);
  let removedCount = 0;
  let removedSize = 0;
  let keptCount = 0;
  for (const platformEntry of fs.readdirSync(napiDir, { withFileTypes: true })) {
    if (!platformEntry.isDirectory()) continue;
    const platformDir = path.join(napiDir, platformEntry.name);
    for (const archEntry of fs.readdirSync(platformDir, { withFileTypes: true })) {
      if (!archEntry.isDirectory()) continue;
      const archDir = path.join(platformDir, archEntry.name);
      if (platformEntry.name === platformName && keepArchitectures.has(archEntry.name)) {
        if (fs.existsSync(path.join(archDir, 'onnxruntime_binding.node'))) keptCount++;
        continue;
      }
      removedSize += getDirSize(archDir);
      fs.rmSync(archDir, { recursive: true });
      removedCount++;
    }
    if (fs.readdirSync(platformDir).length === 0) fs.rmSync(platformDir, { recursive: true });
  }

  if (keptCount !== keepArchitectures.size) {
    throw new Error(
      `AfterPack: onnxruntime-node is missing a native binding for ${platformName}-${arch}. ` +
      'The packaged memory extension would silently fall back to keyword-only retrieval.',
    );
  }
  console.log(
    `AfterPack: Pruned ${removedCount} non-target onnxruntime directories ` +
    `(kept ${platformName}-${[...keepArchitectures].join(',')}, saved ${Math.round(removedSize / 1024 / 1024)}MB)`,
  );
  return { removedCount, keptCount, removedSize, skipped: false };
}

// Assert every buildable source extension made it into resources/extensions
// with its manifest.json (and dist/ when the source has one). Throws on any
// miss. Derives the expected set from packages/extensions so it auto-adapts
// as extensions are added/removed -- no hardcoded id list to drift.
// A truncated rg.exe once passed every existence check (GitHub #1889) and would
// ship a search that cannot start. When the build host can run the target binary
// -- release CI builds each Windows architecture on a native runner -- execute the
// exact file the app resolves (ripgrepPath.ts) rather than trusting its presence.
// Returns whether execution was validated.
exports.validatePackagedRipgrep = validatePackagedRipgrep;
function validatePackagedRipgrep(
  resourcesDir,
  platformName,
  arch,
  { hostPlatform = process.platform, hostArch = process.arch, run = spawnSync } = {},
) {
  if (platformName !== 'win32') return false;

  const rgPath = path.join(resourcesDir, 'app.asar.unpacked/node_modules/@vscode/ripgrep/bin/rg.exe');
  if (!fs.existsSync(rgPath) || !fs.statSync(rgPath).isFile()) {
    throw new Error(`AfterPack: packaged ripgrep is missing: ${rgPath}`);
  }
  if (hostPlatform !== platformName || hostArch !== arch) {
    console.log(`AfterPack: ripgrep present; execution not validated on a ${hostPlatform}-${hostArch} host for ${platformName}-${arch}`);
    return false;
  }

  const result = run(rgPath, ['--version'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const stdout = String(result.stdout ?? '');
  if (result.error || result.status !== 0 || !stdout.startsWith('ripgrep ')) {
    const reason = result.error ? result.error.message : `exit ${result.status}${result.signal ? ` (${result.signal})` : ''}`;
    throw new Error(`AfterPack: packaged ripgrep does not run (${reason}): ${rgPath}\n${stdout}${result.stderr ?? ''}`);
  }
  console.log(`AfterPack: packaged ripgrep runs: ${stdout.split('\n')[0]}`);
  return true;
}

exports.validateBundledExtensions = validateBundledExtensions;
function validateBundledExtensions(resourcesDir) {
  const sourceExtDir = path.join(__dirname, '..', '..', 'extensions');
  const packagedExtDir = path.join(resourcesDir, 'extensions');

  if (!fs.existsSync(sourceExtDir)) {
    console.log('AfterPack: no packages/extensions source dir found, skipping bundled-extensions check');
    return;
  }

  const expected = fs.readdirSync(sourceExtDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(sourceExtDir, e.name, 'manifest.json')))
    .map((e) => e.name);

  if (expected.length === 0) {
    console.log('AfterPack: no source extensions with a manifest.json, skipping bundled-extensions check');
    return;
  }

  const missing = [];
  for (const name of expected) {
    const manifestOk = fs.existsSync(path.join(packagedExtDir, name, 'manifest.json'));
    const sourceHasDist = fs.existsSync(path.join(sourceExtDir, name, 'dist'));
    const distOk = !sourceHasDist || fs.existsSync(path.join(packagedExtDir, name, 'dist'));
    if (!manifestOk || !distOk) {
      missing.push(`${name}${!manifestOk ? ' (manifest.json)' : ''}${manifestOk && !distOk ? ' (dist/)' : ''}`);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `AfterPack: ${missing.length} of ${expected.length} built-in extensions are missing from the packaged app ` +
      `at ${packagedExtDir}. The build cannot continue -- shipping it would produce a release with broken/absent ` +
      `extensions (e.g. Project Memory).\n` +
      `Missing: ${missing.join(', ')}\n` +
      `Likely cause: the extraResources copy of packages/extensions produced nothing or a partial set ` +
      `(historically a minimatch version regression breaking '**/' glob partial-matching -- keep app-builder-lib's ` +
      `minimatch pinned >= 10.2.5).`
    );
  }

  console.log(`AfterPack: verified ${expected.length} built-in extensions bundled into ${path.basename(resourcesDir)}/extensions`);
}

function getDirSize(dirPath) {
  let size = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        size += getDirSize(fullPath);
      } else {
        size += fs.statSync(fullPath).size;
      }
    }
  } catch {}
  return size;
}
