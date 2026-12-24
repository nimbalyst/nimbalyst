// @vitest-environment node
import { expect, it } from 'vitest';
import { shouldBlockMcpAppNavigation } from '../mcpAppNavigation';

const shell = 'nim-preview://mcp-app/shell?handle=fixture';
const bound = { url: shell, frameTreeNodeId: 17 };
const host = { url: 'http://localhost:5273', frameTreeNodeId: 1 };

it('blocks navigation away, reload and redirects for the bound frame', () => {
  const details = { url: 'https://blocked.example.test/', frame: bound, initiator: bound };
  expect(shouldBlockMcpAppNavigation(details, true)).toBe(true);
  const reload = { ...details, url: shell };
  expect(shouldBlockMcpAppNavigation(reload, true)).toBe(true);
  expect(shouldBlockMcpAppNavigation({ ...details, frame: host }, false)).toBe(true);
  expect(shouldBlockMcpAppNavigation({ ...details, frame: host, initiator: host }, false)).toBe(false);
});

it('allows the host to initiate the original shell navigation', () => {
  expect(shouldBlockMcpAppNavigation({ frame: null, initiator: host }, false)).toBe(false);
});
