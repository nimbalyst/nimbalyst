// Builds with NIMBALYST_ON_DEMAND_AGENTS=1 ship without the Claude and Codex binaries.
// on-demand-agents.json tells the app which npm packages to download when the user installs an agent.
const fs = require('fs');
const path = require('path');

const LOCKFILE = path.join(__dirname, '../../../pnpm-lock.yaml');

/** Version, download URL and lockfile checksum of a packaged npm package. */
function describePackage(dir, lockfile) {
  const { name, version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const integrity = lockfile.split(`'${name}@${version}':\n    resolution: {integrity: `)[1]?.split(/[},]/)[0];
  if (!integrity?.startsWith('sha512-')) throw new Error(`No sha512 checksum for ${name}@${version} in pnpm-lock.yaml`);
  return { version, url: `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`, integrity };
}

/** Removes the agent binaries from a packaged Linux app. Fails when one is not where it is expected, instead of shipping it. */
function unbundleAgents(resourcesDir, platform, arch, lockfile = fs.readFileSync(LOCKFILE, 'utf8')) {
  if (platform !== 'linux') throw new Error(`On-demand agents are only supported in Linux packages, not ${platform}`);
  const modules = path.join(resourcesDir, 'app.asar.unpacked/node_modules');
  const codex = path.join(modules, `@openai/codex-linux-${arch}`);
  const agents = {
    'claude-code': describePackage(path.join(modules, `@anthropic-ai/claude-agent-sdk-linux-${arch}`), lockfile),
    'openai-codex': describePackage(codex, lockfile),
  };
  fs.rmSync(path.join(resourcesDir, 'claude-runtime'), { recursive: true });
  fs.rmSync(codex, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'on-demand-agents.json'), JSON.stringify(agents, null, 2));
}

module.exports = { unbundleAgents };
