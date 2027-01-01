// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const { unbundleAgents } = createRequire(import.meta.url)('../on-demand-agents.js');

// The target differs from the computer that runs the build when cross-compiling.
const arch = process.arch === 'x64' ? 'arm64' : 'x64';
const lockfile = `
  '@anthropic-ai/claude-agent-sdk-linux-${arch}@1.0.0':
    resolution: {integrity: sha512-claude==}
  '@openai/codex@2.0.0-linux-${arch}':
    resolution: {integrity: sha512-codex==}
`;
let root: string;
const write = (file: string, content: unknown) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), JSON.stringify(content));
};
const modules = 'app.asar.unpacked/node_modules';
const claude = `claude-runtime/linux-${arch}/claude`;
const codex = `${modules}/@openai/codex-linux-${arch}`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'on-demand-'));
  write(claude, 'binary');
  write(`${modules}/@anthropic-ai/claude-agent-sdk-linux-${arch}/package.json`, { name: `@anthropic-ai/claude-agent-sdk-linux-${arch}`, version: '1.0.0' });
  write(`${codex}/package.json`, { name: '@openai/codex', version: `2.0.0-linux-${arch}` });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('replaces the binaries of the target with the packages to download', () => {
  unbundleAgents(root, 'linux', arch, lockfile);
  expect(fs.existsSync(path.join(root, claude))).toBe(false);
  expect(fs.existsSync(path.join(root, codex))).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(root, 'on-demand-agents.json'), 'utf8'))).toEqual({
    'claude-code': {
      version: '1.0.0',
      url: `https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-${arch}/-/claude-agent-sdk-linux-${arch}-1.0.0.tgz`,
      integrity: 'sha512-claude==',
    },
    'openai-codex': {
      version: `2.0.0-linux-${arch}`,
      url: `https://registry.npmjs.org/@openai/codex/-/codex-2.0.0-linux-${arch}.tgz`,
      integrity: 'sha512-codex==',
    },
  });
});

it('fails the build, and removes nothing, when the lockfile has no checksum', () => {
  expect(() => unbundleAgents(root, 'linux', arch, '')).toThrow(/No sha512 checksum/);
  expect(fs.existsSync(path.join(root, claude))).toBe(true);
});

it('fails the build when a binary is not where it is expected', () => {
  fs.rmSync(path.join(root, 'claude-runtime'), { recursive: true });
  expect(() => unbundleAgents(root, 'linux', arch, lockfile)).toThrow(/claude-runtime/);
});
