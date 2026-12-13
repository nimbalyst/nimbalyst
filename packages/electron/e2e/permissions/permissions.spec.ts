/**
 * Consolidated permission tests (no real AI required).
 *
 * From:
 * - trust-and-persistence.spec.ts (trust toast workflow, tool/URL pattern persistence)
 * - webfetch-url-persistence.spec.ts (URL pattern persistence, isUrlAllowed, wildcards)
 *
 * All tests share a single Electron app instance with beforeAll/afterAll.
 * Launched with permissionMode: 'none' so the fresh folder gets the automatic
 * Agent-verified default and the bottom trust notice for the trust workflow tests.
 * After trust workflow tests, workspace is trusted via IPC for remaining tests.
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import {
  launchElectronApp,
  createTempWorkspace,
  waitForAppReady,
  dismissProjectTrustToast,
  TEST_TIMEOUTS,
} from '../helpers';
import {
  PLAYWRIGHT_TEST_SELECTORS,
  dismissAPIKeyDialog,
} from '../utils/testHelpers';
import {
  getWorkspacePermissions,
  trustWorkspace,
  setPermissionMode,
  addAllowedPattern,
  addAllowedUrlPattern,
  isUrlAllowed,
  resetPermissions,
} from '../utils/permissionTestHelpers';
import * as fs from 'fs/promises';
import * as path from 'path';

test.setTimeout(60000);

test.describe.configure({ mode: 'serial' });

let electronApp: ElectronApplication;
let page: Page;
let workspaceDir: string;

test.beforeAll(async () => {
  workspaceDir = await createTempWorkspace();

  // Create test files
  await fs.writeFile(
    path.join(workspaceDir, 'test.md'),
    '# Test Document\n\nTest content.\n',
    'utf8'
  );

  // Launch with 'none' so the never-configured folder gets the default trust notice
  electronApp = await launchElectronApp({ workspace: workspaceDir, permissionMode: 'none' });
  page = await electronApp.firstWindow();

  await waitForAppReady(page);
  await dismissAPIKeyDialog(page);

  // Wait for workspace sidebar to be ready
  await expect(page.locator(PLAYWRIGHT_TEST_SELECTORS.workspaceSidebar))
    .toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
});

test.afterAll(async () => {
  await electronApp?.close();
  await fs.rm(workspaceDir, { recursive: true, force: true }).catch(() => {});
});

// ============================================================================
// Trust Workflow Tests (from trust-and-persistence.spec.ts)
// These run first because they need the trust toast to appear
// ============================================================================

test.describe('Trust Workflow', () => {
  // A never-configured folder with no .mcp.json and no .claude settings gets
  // Agent-verified automatically (trustSource 'default') and a non-blocking
  // bottom notice instead of the old blocking modal. "Change" opens the four
  // choices; saving one records it as the user's choice.
  test('default trust: fresh folder gets Agent-verified + notice -> Change -> Save records the user choice', async () => {
    const notice = page.locator(PLAYWRIGHT_TEST_SELECTORS.trustNotice);
    await expect(notice).toBeVisible({ timeout: TEST_TIMEOUTS.SIDEBAR_LOAD });
    await expect(notice).toHaveAttribute('data-kind', 'default_applied');

    // The default was written to the store, marked as coming from the default.
    const defaultState = await page.evaluate(
      (wsDir) => window.electronAPI.invoke('permissions:getTrustState', wsDir),
      workspaceDir
    );
    expect(defaultState).toMatchObject({
      permissionMode: 'bypass-all',
      allowAllUsesClassifier: true,
      trustSource: 'default',
      neverConfigured: false,
    });

    // Change -> choices dialog -> pick "Allow edits only" -> Save
    await notice.locator(PLAYWRIGHT_TEST_SELECTORS.trustNoticeChoose).click();
    const dialog = page.locator(PLAYWRIGHT_TEST_SELECTORS.trustChoicesDialog);
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await dialog.locator('input[type="radio"][value="allow-edits-only"]').check();
    await page.locator(PLAYWRIGHT_TEST_SELECTORS.trustChoicesSave).click();

    await expect(dialog).not.toBeVisible({ timeout: 3000 });
    await expect(notice).not.toBeVisible({ timeout: 3000 });

    await expect.poll(() => page.evaluate(
      (wsDir) => window.electronAPI.invoke('permissions:getTrustState', wsDir),
      workspaceDir
    ), { timeout: 3000 }).toMatchObject({
      permissionMode: 'allow-all',
      allowAllUsesClassifier: false,
      trustSource: 'user',
    });
  });

  // A folder the user untrusted stores {permissionMode: null}; the automatic
  // default must never re-trust it. Cancel in the choices dialog keeps it
  // untrusted.
  test('untrusted folder: default trust is not re-applied, Cancel in the choices keeps it untrusted', async () => {
    await page.evaluate(async (wsDir) => {
      await window.electronAPI.invoke('permissions:revokeWorkspaceTrust', wsDir);
    }, workspaceDir);

    const reapply = await page.evaluate(
      (wsDir) => window.electronAPI.invoke('permissions:applyDefaultTrust', wsDir),
      workspaceDir
    );
    expect(reapply.outcome).toBe('configured');
    expect(reapply.state).toMatchObject({ permissionMode: null, trustSource: 'user' });

    // Open the choices the way the Developer menu does (the gutter's
    // Permissions indicator can be hidden by the user), then Cancel.
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      win?.webContents.send('show-trust-toast');
    });
    const dialog = page.locator(PLAYWRIGHT_TEST_SELECTORS.trustChoicesDialog);
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await page.locator(PLAYWRIGHT_TEST_SELECTORS.trustChoicesCancel).click();
    await expect(dialog).not.toBeVisible({ timeout: 3000 });

    const after = await page.evaluate(
      (wsDir) => window.electronAPI.invoke('permissions:getTrustState', wsDir),
      workspaceDir
    );
    expect(after.permissionMode).toBeNull();
    await expect(page.locator(PLAYWRIGHT_TEST_SELECTORS.trustNotice)).not.toBeVisible();
  });
});

// ============================================================================
// Permission Persistence Tests (from trust-and-persistence.spec.ts)
// These tests trust the workspace via IPC before running.
// ============================================================================

test.describe('Permission Persistence', () => {
  test('Tool pattern: adding pattern via IPC persists correctly', async () => {
    // Trust the workspace and set to "ask" mode via IPC
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');

    // Verify initial state - no patterns saved
    let permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.isTrusted).toBe(true);
    expect(permissions.permissionMode).toBe('ask');
    expect(permissions.allowedPatterns).toHaveLength(0);

    // Add a tool pattern (simulates "Allow Always" for WebSearch)
    await addAllowedPattern(page, workspaceDir, 'websearch', 'Search the web');

    // Verify pattern was saved
    permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.allowedPatterns.some(p => p.pattern === 'websearch')).toBe(true);
    // displayName is not persisted: permissions:addAllowedPattern ignores it
    // and writes only the tool pattern to the Claude settings file.
  });

  test('URL pattern: adding hostname pattern via IPC persists correctly', async () => {
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');

    // Add a URL pattern (simulates "Allow Always" for WebFetch)
    await addAllowedUrlPattern(page, workspaceDir, 'example.com', 'Allow fetching from example.com');

    // Verify URL pattern was saved
    const permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.allowedUrlPatterns.some(p => p.pattern === 'example.com')).toBe(true);
    expect(permissions.allowedUrlPatterns.some(p => p.description === 'Allow fetching from example.com')).toBe(true);
  });

  test('Permission mode: changing mode persists correctly', async () => {
    await trustWorkspace(page, workspaceDir);

    // Set to 'ask' mode
    await setPermissionMode(page, workspaceDir, 'ask');
    let permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.permissionMode).toBe('ask');

    // Change to 'allow-all' mode
    await setPermissionMode(page, workspaceDir, 'allow-all');
    permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.permissionMode).toBe('allow-all');

    // Change back to 'ask' mode
    await setPermissionMode(page, workspaceDir, 'ask');
    permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.permissionMode).toBe('ask');
  });

  test('Multiple patterns: can add multiple tool and URL patterns', async () => {
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');

    // Add multiple tool patterns
    await addAllowedPattern(page, workspaceDir, 'edit', 'Edit files in project');
    await addAllowedPattern(page, workspaceDir, 'bash:npm test', 'Run npm test');

    // Add multiple URL patterns
    await addAllowedUrlPattern(page, workspaceDir, 'github.com', 'Allow github.com');

    // Verify all patterns were saved (includes patterns from previous tests)
    const permissions = await getWorkspacePermissions(page, workspaceDir);

    // Verify tool patterns exist
    expect(permissions.allowedPatterns.some(p => p.pattern === 'websearch')).toBe(true);
    expect(permissions.allowedPatterns.some(p => p.pattern === 'edit')).toBe(true);
    expect(permissions.allowedPatterns.some(p => p.pattern === 'bash:npm test')).toBe(true);

    // Verify URL patterns exist
    expect(permissions.allowedUrlPatterns.some(p => p.pattern === 'example.com')).toBe(true);
    expect(permissions.allowedUrlPatterns.some(p => p.pattern === 'github.com')).toBe(true);
  });
});

// ============================================================================
// WebFetch URL Pattern Persistence (from webfetch-url-persistence.spec.ts)
// ============================================================================

test.describe('WebFetch URL pattern persistence', () => {
  test('setup: reset permissions for URL pattern tests', async () => {
    await resetPermissions(page, workspaceDir);
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');
  });

  test('isUrlAllowed returns true immediately after adding pattern', async () => {
    const initialCheck = await isUrlAllowed(page, workspaceDir, 'https://example.com/some/path');
    expect(initialCheck).toBe(false);

    await addAllowedUrlPattern(page, workspaceDir, 'example.com', 'Allow fetching from example.com');

    const afterAddCheck = await isUrlAllowed(page, workspaceDir, 'https://example.com/some/path');
    expect(afterAddCheck).toBe(true);

    const differentPathCheck = await isUrlAllowed(page, workspaceDir, 'https://example.com/another/path');
    expect(differentPathCheck).toBe(true);

    const differentDomainCheck = await isUrlAllowed(page, workspaceDir, 'https://other.com/path');
    expect(differentDomainCheck).toBe(false);
  });

  test('isUrlAllowed works for multiple patterns', async () => {
    await addAllowedUrlPattern(page, workspaceDir, 'example.com', 'Allow example.com');
    await addAllowedUrlPattern(page, workspaceDir, 'github.com', 'Allow github.com');
    await addAllowedUrlPattern(page, workspaceDir, 'docs.anthropic.com', 'Allow docs.anthropic.com');

    expect(await isUrlAllowed(page, workspaceDir, 'https://example.com/foo')).toBe(true);
    expect(await isUrlAllowed(page, workspaceDir, 'https://github.com/user/repo')).toBe(true);
    expect(await isUrlAllowed(page, workspaceDir, 'https://docs.anthropic.com/api')).toBe(true);

    expect(await isUrlAllowed(page, workspaceDir, 'https://malicious.com/hack')).toBe(false);
  });

  test('pattern saved to disk and retrieved correctly', async () => {
    await addAllowedUrlPattern(page, workspaceDir, 'docs.anthropic.com', 'Anthropic docs');

    const permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.allowedUrlPatterns.some(p => p.pattern === 'docs.anthropic.com')).toBe(true);

    expect(await isUrlAllowed(page, workspaceDir, 'https://docs.anthropic.com/claude/api')).toBe(true);
  });

  test('persists across app restart', async () => {
    await resetPermissions(page, workspaceDir);
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');
    await addAllowedUrlPattern(page, workspaceDir, 'example.com', 'Allow example.com');

    expect(await isUrlAllowed(page, workspaceDir, 'https://example.com/test')).toBe(true);

    // Close and relaunch
    await electronApp.evaluate(async ({ app }) => {
      app.exit(0);
    });
    await new Promise(resolve => setTimeout(resolve, 1000));

    electronApp = await launchElectronApp({ workspace: workspaceDir, permissionMode: 'none' });
    page = await electronApp.firstWindow();
    await waitForAppReady(page);
    await dismissProjectTrustToast(page);
    await dismissAPIKeyDialog(page);

    const afterRestartCheck = await isUrlAllowed(page, workspaceDir, 'https://example.com/test');
    expect(afterRestartCheck).toBe(true);

    const permissions = await getWorkspacePermissions(page, workspaceDir);
    expect(permissions.allowedUrlPatterns.some(p => p.pattern === 'example.com')).toBe(true);
  });

  test('multiple checks use same cached engine', async () => {
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');
    await addAllowedUrlPattern(page, workspaceDir, 'example.com', 'Allow example.com');

    const results: boolean[] = [];
    for (let i = 0; i < 10; i++) {
      const result = await isUrlAllowed(page, workspaceDir, `https://example.com/path${i}`);
      results.push(result);
    }
    expect(results.every(r => r === true)).toBe(true);
  });

  test('wildcard pattern allows all URLs', async () => {
    await resetPermissions(page, workspaceDir);
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');

    expect(await isUrlAllowed(page, workspaceDir, 'https://example.com/test')).toBe(false);
    expect(await isUrlAllowed(page, workspaceDir, 'https://random-site.com/page')).toBe(false);

    await addAllowedUrlPattern(page, workspaceDir, '*', 'Allow all web fetches');

    expect(await isUrlAllowed(page, workspaceDir, 'https://example.com/test')).toBe(true);
    expect(await isUrlAllowed(page, workspaceDir, 'https://random-site.com/page')).toBe(true);
    expect(await isUrlAllowed(page, workspaceDir, 'https://any.domain.com/any/path')).toBe(true);
  });

  test('subdomain handling', async () => {
    await resetPermissions(page, workspaceDir);
    await trustWorkspace(page, workspaceDir);
    await setPermissionMode(page, workspaceDir, 'ask');

    await addAllowedUrlPattern(page, workspaceDir, 'docs.anthropic.com', 'Allow docs subdomain');

    expect(await isUrlAllowed(page, workspaceDir, 'https://docs.anthropic.com/api')).toBe(true);
    expect(await isUrlAllowed(page, workspaceDir, 'https://anthropic.com/home')).toBe(false);
    expect(await isUrlAllowed(page, workspaceDir, 'https://api.anthropic.com/v1')).toBe(false);
  });
});
