// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const allWindows = vi.hoisted(() => ({ list: [] as unknown[], focused: null as unknown }));
vi.mock('electron', async () => {
    const { EventEmitter } = await import('node:events');
    return {
        app: Object.assign(new EventEmitter(), { isReady: vi.fn(() => true), quit: vi.fn(), isPackaged: false, focus: vi.fn() }),
        // Every live window, helpers included, as Electron reports them.
        BrowserWindow: { getAllWindows: () => allWindows.list, getFocusedWindow: () => allWindows.focused },
    };
});
vi.mock('../../utils/store', () => ({ getAttachedFolders: () => [] }));
vi.mock('../../utils/logger', () => ({ logger: { main: { info: vi.fn(), error: vi.fn() } } }));

import { tmpdir } from 'node:os';
import { app, type BrowserWindow } from 'electron';
import { logger } from '../../utils/logger';
import { windows } from '../windowState';
import { beginStartupActivation, finishStartupWindowCreation, resetStartupActivationForTests } from '../StartupActivation';
import {
    initializeApplicationWindowRecovery,
    recoverAfterWindowClosed,
} from '../ApplicationWindowRecovery';
import { handleSecondInstance } from '../secondInstanceActivation';

function windowStub() {
    return {
        id: 1,
        isDestroyed: vi.fn(() => false),
        isMinimized: vi.fn(() => false),
        restore: vi.fn(), show: vi.fn(), focus: vi.fn(),
    };
}

describe('application window recovery (#1609)', () => {
    let dispose: () => void;
    let quitting: boolean;
    let preferred: BrowserWindow | null;
    let manager: BrowserWindow | null;
    const createManager = vi.fn(() => {
        manager = windowStub() as unknown as BrowserWindow;
        return manager;
    });
    
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        windows.clear();
        allWindows.list = [];
        allWindows.focused = null;
        resetStartupActivationForTests();
        quitting = false;
        preferred = manager = null;
        vi.mocked(app.isReady).mockReturnValue(true);
        dispose = initializeApplicationWindowRecovery({
            isQuitting: () => quitting,
            getPreferredProjectWindow: () => preferred,
            getEmptyWindow: () => manager,
            createEmptyWindow: createManager,
        });
    });
    afterEach(() => {
        dispose();
        resetStartupActivationForTests();
        windows.clear();
        vi.useRealTimers();
    });

    it('Dock activation opens one manager when no managed windows remain', () => {
        app.emit('activate');
        expect(createManager).toHaveBeenCalledOnce();
        // Creation waits for its own ready-to-show; activation must not paint it early.
        expect(manager!.show).not.toHaveBeenCalled();
        app.emit('activate');
        expect(createManager).toHaveBeenCalledOnce();
        expect(manager!.show).toHaveBeenCalledOnce();
    });

    it('restores the most recently focused project, even when hidden or minimized', () => {
        const older = windowStub();
        const recent = windowStub();
        recent.isMinimized.mockReturnValue(true);
        windows.set(1, older as unknown as BrowserWindow);
        windows.set(2, recent as unknown as BrowserWindow);
        preferred = recent as unknown as BrowserWindow;
        app.emit('activate');
        expect(recent.restore).toHaveBeenCalledOnce();
        expect(recent.show).toHaveBeenCalledOnce();
        expect(recent.focus).toHaveBeenCalledOnce();
        expect(older.show).not.toHaveBeenCalled();
        expect(createManager).not.toHaveBeenCalled();
    });

    it('ignores stale destroyed registry entries and restores a hidden manager', () => {
        const stale = windowStub();
        stale.isDestroyed.mockReturnValue(true);
        windows.set(1, stale as unknown as BrowserWindow);
        preferred = stale as unknown as BrowserWindow;
        const existing = windowStub();
        existing.isMinimized.mockReturnValue(true);
        manager = existing as unknown as BrowserWindow;
        app.emit('activate');
        expect(existing.restore).toHaveBeenCalledOnce();
        expect(existing.show).toHaveBeenCalledOnce();
        expect(existing.focus).toHaveBeenCalledOnce();
        expect(stale.show).not.toHaveBeenCalled();
        expect(createManager).not.toHaveBeenCalled();
    });

    it('recovers on the last project close without needing window-all-closed', async () => {
        recoverAfterWindowClosed('project');
        await vi.runAllTimersAsync();
        expect(createManager).toHaveBeenCalledOnce();
    });

    it('coalesces project-closed and window-all-closed into one recovery', async () => {
        recoverAfterWindowClosed('project');
        app.emit('window-all-closed');
        await vi.runAllTimersAsync();
        expect(createManager).toHaveBeenCalledOnce();
    });

    it('does not recover if a replacement project registers before the close settles', async () => {
        recoverAfterWindowClosed('project');
        windows.set(2, windowStub() as unknown as BrowserWindow);
        await vi.runAllTimersAsync();
        expect(createManager).not.toHaveBeenCalled();
    });

    it('does not refocus an existing manager as a side effect of project closure', async () => {
        manager = windowStub() as unknown as BrowserWindow;
        recoverAfterWindowClosed('project');
        await vi.runAllTimersAsync();
        expect(manager.show).not.toHaveBeenCalled();
        expect(createManager).not.toHaveBeenCalled();
    });

    it('does not resurrect windows when quit begins with recovery queued', async () => {
        recoverAfterWindowClosed('project');
        quitting = true;
        app.emit('activate');
        await vi.runAllTimersAsync();
        expect(createManager).not.toHaveBeenCalled();
    });

    it('ignores activation before Electron is ready', () => {
        vi.mocked(app.isReady).mockReturnValue(false);
        app.emit('activate');
        expect(createManager).not.toHaveBeenCalled();
    });

    it('does not open or reveal extra windows during startup activation', () => {
        beginStartupActivation();
        app.emit('activate');
        expect(createManager).not.toHaveBeenCalled();
        finishStartupWindowCreation();
        app.emit('activate');
        expect(createManager).toHaveBeenCalledOnce();
    });

    it('reveals the manager without activating when the last project closes in the background', async () => {
        app.emit('did-resign-active');
        recoverAfterWindowClosed('project');
        await vi.runAllTimersAsync();
        expect(createManager).toHaveBeenCalledWith({ revealInactive: true });

        manager = null;
        app.emit('did-become-active');
        recoverAfterWindowClosed('project');
        await vi.runAllTimersAsync();
        expect(createManager).toHaveBeenLastCalledWith({ revealInactive: false });
    });

    it.each([
        ['darwin', false],
        ['win32', true],
        ['linux', true],
    ] as const)('closing the start page with nothing else open on %s never reopens it; quits: %s', async (platform, quits) => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: platform });
        try {
            // The start page's closed event precedes window-all-closed.
            recoverAfterWindowClosed('empty');
            app.emit('window-all-closed');
            await vi.runAllTimersAsync();
            expect(createManager).not.toHaveBeenCalled();
            expect(vi.mocked(app.quit).mock.calls.length > 0).toBe(quits);
            if (!quits) {
                // macOS stays alive with no window; the Dock brings the start page back.
                app.emit('activate');
                expect(createManager).toHaveBeenCalledOnce();
            }
        } finally {
            Object.defineProperty(process, 'platform', original);
        }
    });

    it.each(['win32', 'linux'] as const)('on %s a start page closed while another window is visible quits when that window closes', async (platform) => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
        Object.defineProperty(process, 'platform', { value: platform });
        const about = { ...windowStub(), isVisible: () => true };
        allWindows.list = [about];
        try {
            recoverAfterWindowClosed('empty');
            await vi.runAllTimersAsync();
            expect(app.quit).not.toHaveBeenCalled();
            // About closes: nothing reopens the dismissed start page.
            allWindows.list = [];
            app.emit('window-all-closed');
            await vi.runAllTimersAsync();
            expect(app.quit).toHaveBeenCalledOnce();
            expect(createManager).not.toHaveBeenCalled();
        } finally {
            allWindows.list = [];
            Object.defineProperty(process, 'platform', original);
        }
    });

    it('a project closed after the start page was dismissed brings the start page back', async () => {
        recoverAfterWindowClosed('empty');
        await vi.runAllTimersAsync();
        recoverAfterWindowClosed('project');
        await vi.runAllTimersAsync();
        expect(createManager).toHaveBeenCalledOnce();
    });

    describe('relaunch while running (second-instance, #1189)', () => {
        // A dev argv: [electron, appPath, ...user args].
        const bareLaunch = ['/usr/bin/electron', '/app'];
        const handlers = { handleDeepLink: vi.fn(), openLaunchTarget: vi.fn(() => true) };
        let captureHelper: ReturnType<typeof windowStub>;
        beforeEach(() => {
            // The hidden offscreen capture window (?mode=capture) is a live
            // BrowserWindow but never a registered project window.
            captureHelper = windowStub();
            allWindows.list = [captureHelper];
        });
        const relaunch = (argv = bareLaunch) => handleSecondInstance(argv, '/home/user', handlers);

        it('opens the Project Manager when only the hidden capture window is alive', () => {
            relaunch();
            expect(createManager).toHaveBeenCalledOnce();
            expect(captureHelper.focus).not.toHaveBeenCalled();
            expect(captureHelper.show).not.toHaveBeenCalled();
        });

        it('shows and focuses a hidden project window instead of the helper', () => {
            const hiddenProject = windowStub();
            windows.set(1, hiddenProject as unknown as BrowserWindow);
            allWindows.list = [captureHelper, hiddenProject];
            relaunch();
            expect(hiddenProject.show).toHaveBeenCalledOnce();
            expect(hiddenProject.focus).toHaveBeenCalledOnce();
            expect(captureHelper.focus).not.toHaveBeenCalled();
            expect(createManager).not.toHaveBeenCalled();
        });

        it('does nothing, and does not throw, while startup activation is pending', () => {
            beginStartupActivation();
            expect(() => relaunch()).not.toThrow();
            expect(createManager).not.toHaveBeenCalled();
            expect(captureHelper.focus).not.toHaveBeenCalled();
            expect(captureHelper.show).not.toHaveBeenCalled();
        });

        it('skips the fallback when the launch target was opened', () => {
            const folder = tmpdir();
            relaunch([...bareLaunch, folder]);
            expect(handlers.openLaunchTarget).toHaveBeenCalledWith({ kind: 'directory', path: folder });
            expect(createManager).not.toHaveBeenCalled();
            expect(captureHelper.focus).not.toHaveBeenCalled();
        });

        it('forwards a deep link and still brings an app window back', () => {
            relaunch([...bareLaunch, 'nimbalyst://open?x=1']);
            expect(handlers.handleDeepLink).toHaveBeenCalledWith('nimbalyst://open?x=1');
            expect(handlers.openLaunchTarget).not.toHaveBeenCalled();
            expect(createManager).toHaveBeenCalledOnce();
        });

        it('logs instead of throwing when window recovery is not initialized', () => {
            dispose();
            expect(() => relaunch()).not.toThrow();
            expect(logger.main.error).toHaveBeenCalledOnce();
            expect(createManager).not.toHaveBeenCalled();
        });
    });

    describe('macOS Menu Bar Island Space-switch coordination', () => {
        let originalPlatform: PropertyDescriptor;

        beforeEach(() => {
            originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
            Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
        });

        afterEach(() => {
            Object.defineProperty(process, 'platform', originalPlatform);
        });

        it('temporarily hides the Menu Bar Island on Dock activation and Cmd+Tab when unfocused', async () => {
            const hideIsland = vi.fn(() => true);
            const islandInteracting = vi.fn(() => false);
            dispose();
            dispose = initializeApplicationWindowRecovery({
                isQuitting: () => quitting,
                getPreferredProjectWindow: () => preferred,
                getEmptyWindow: () => manager,
                createEmptyWindow: createManager,
                isMenuBarIslandVisible: () => true,
                isMenuBarIslandInteracting: islandInteracting,
                temporarilyHideMenuBarIsland: hideIsland,
            });

            const project = windowStub();
            windows.set(1, project as unknown as BrowserWindow);
            preferred = project as unknown as BrowserWindow;

            // Cmd+Tab activation with island visible and no focused app window
            app.emit('did-become-active');
            await vi.advanceTimersByTimeAsync(160);
            expect(hideIsland).toHaveBeenCalledWith(950);
            expect(project.focus).toHaveBeenCalled();

            // Skipping when user is actively interacting with the island
            hideIsland.mockClear();
            project.focus.mockClear();
            islandInteracting.mockReturnValue(true);
            app.emit('did-become-active');
            await vi.advanceTimersByTimeAsync(160);
            expect(hideIsland).not.toHaveBeenCalled();
            expect(project.focus).not.toHaveBeenCalled();

            // Dock click (activate) on a minimized target hides island before restoring
            islandInteracting.mockReturnValue(false);
            project.isMinimized.mockReturnValue(true);
            app.emit('activate');
            expect(hideIsland).toHaveBeenCalledWith(950);
            expect(project.show).toHaveBeenCalled();
        });

        function recoveryWith(hideIsland: () => boolean) {
            dispose();
            dispose = initializeApplicationWindowRecovery({
                isQuitting: () => quitting,
                getPreferredProjectWindow: () => preferred,
                getEmptyWindow: () => manager,
                createEmptyWindow: createManager,
                isMenuBarIslandVisible: () => true,
                isMenuBarIslandInteracting: () => false,
                temporarilyHideMenuBarIsland: hideIsland,
            });
        }

        function visibleProject(executeJavaScript: () => Promise<unknown> = () => Promise.resolve('visible')) {
            const project = {
                ...windowStub(),
                isVisible: vi.fn(() => true),
                isFullScreen: vi.fn(() => false),
                webContents: { executeJavaScript: vi.fn(executeJavaScript) },
            };
            windows.set(1, project as unknown as BrowserWindow);
            preferred = project as unknown as BrowserWindow;
            return project;
        }

        it('Dock activation of a visible, non-fullscreen window does not hide the island or schedule a refocus', async () => {
            const hideIsland = vi.fn(() => true);
            recoveryWith(hideIsland);
            const project = visibleProject();
            app.emit('activate');
            await vi.advanceTimersByTimeAsync(200);
            expect(hideIsland).not.toHaveBeenCalled();
            expect(project.show).toHaveBeenCalledOnce();
            expect(project.focus).toHaveBeenCalledOnce();
            expect(vi.mocked(app.focus)).not.toHaveBeenCalled();
        });

        it('Dock activation of a fullscreen window hides the island and refocuses across Spaces', async () => {
            const hideIsland = vi.fn(() => true);
            recoveryWith(hideIsland);
            const project = visibleProject();
            project.isFullScreen.mockReturnValue(true);
            app.emit('activate');
            expect(hideIsland).toHaveBeenCalledWith(950);
            await vi.advanceTimersByTimeAsync(60);
            expect(project.focus).toHaveBeenCalledTimes(2);
            expect(vi.mocked(app.focus)).toHaveBeenCalledOnce();
        });

        it('Dock activation foregrounds a window the renderer reports hidden', async () => {
            const hideIsland = vi.fn(() => true);
            recoveryWith(hideIsland);
            const project = visibleProject(() => Promise.resolve('hidden'));
            app.emit('activate');
            await vi.advanceTimersByTimeAsync(200);
            expect(hideIsland).toHaveBeenCalledWith(950);
            expect(vi.mocked(app.focus)).toHaveBeenCalledOnce();
        });

        describe('async hidden probe goes stale', () => {
            function stalledCmdTab() {
                const hideIsland = vi.fn(() => true);
                recoveryWith(hideIsland);
                let resolveProbe!: (state: string) => void;
                const project = visibleProject(() => new Promise((resolve) => { resolveProbe = resolve as (s: string) => void; }));
                allWindows.focused = project;
                app.emit('did-become-active');
                return { hideIsland, project, resolveProbe: () => resolveProbe };
            }

            it('does not steal focus when the user focuses another window while the probe is pending', async () => {
                const { hideIsland, project, resolveProbe } = stalledCmdTab();
                await vi.advanceTimersByTimeAsync(130);
                expect(project.webContents.executeJavaScript).toHaveBeenCalledOnce();
                const other = windowStub();
                allWindows.focused = other;
                app.emit('browser-window-focus', {}, other);
                resolveProbe()('hidden');
                await vi.advanceTimersByTimeAsync(100);
                expect(hideIsland).not.toHaveBeenCalled();
                expect(project.show).not.toHaveBeenCalled();
                expect(project.focus).not.toHaveBeenCalled();
            });

            it('does not foreground after the app resigned active and became active again', async () => {
                const { hideIsland, project, resolveProbe } = stalledCmdTab();
                await vi.advanceTimersByTimeAsync(130);
                app.emit('did-resign-active');
                app.emit('did-become-active');
                resolveProbe()('hidden');
                await vi.advanceTimersByTimeAsync(10);
                expect(hideIsland).not.toHaveBeenCalled();
                expect(project.focus).not.toHaveBeenCalled();
            });

            it('does not foreground when focus moved without a focus event reaching us', async () => {
                const { hideIsland, project, resolveProbe } = stalledCmdTab();
                await vi.advanceTimersByTimeAsync(130);
                allWindows.focused = windowStub();
                resolveProbe()('hidden');
                await vi.advanceTimersByTimeAsync(10);
                expect(hideIsland).not.toHaveBeenCalled();
                expect(project.focus).not.toHaveBeenCalled();
            });

            it('cancels the 30 ms refocus from a cross-Space foreground when another window gains focus', async () => {
                const { hideIsland, project, resolveProbe } = stalledCmdTab();
                await vi.advanceTimersByTimeAsync(130);
                resolveProbe()('hidden');
                await vi.advanceTimersByTimeAsync(5);
                expect(hideIsland).toHaveBeenCalledWith(950);
                project.focus.mockClear();
                const other = windowStub();
                allWindows.focused = other;
                app.emit('browser-window-focus', {}, other);
                await vi.advanceTimersByTimeAsync(60);
                expect(project.focus).not.toHaveBeenCalled();
                expect(vi.mocked(app.focus)).not.toHaveBeenCalled();
            });

            it('cancels the 30 ms Dock refocus when another window gains focus', async () => {
                const hideIsland = vi.fn(() => true);
                recoveryWith(hideIsland);
                const project = visibleProject();
                project.isMinimized.mockReturnValue(true);
                app.emit('activate');
                expect(hideIsland).toHaveBeenCalledWith(950);
                project.focus.mockClear();
                const other = windowStub();
                allWindows.focused = other;
                app.emit('browser-window-focus', {}, other);
                await vi.advanceTimersByTimeAsync(60);
                expect(project.focus).not.toHaveBeenCalled();
                expect(vi.mocked(app.focus)).not.toHaveBeenCalled();
            });

            it('still runs the Dock refocus when only the target itself gains focus', async () => {
                recoveryWith(vi.fn(() => true));
                const project = visibleProject();
                project.isMinimized.mockReturnValue(true);
                app.emit('activate');
                allWindows.focused = project;
                app.emit('browser-window-focus', {}, project);
                await vi.advanceTimersByTimeAsync(60);
                expect(vi.mocked(app.focus)).toHaveBeenCalledOnce();
            });

            it('still foregrounds when nothing changed during the probe', async () => {
                const { hideIsland, project, resolveProbe } = stalledCmdTab();
                await vi.advanceTimersByTimeAsync(130);
                resolveProbe()('hidden');
                await vi.advanceTimersByTimeAsync(100);
                expect(hideIsland).toHaveBeenCalledWith(950);
                expect(project.focus).toHaveBeenCalled();
            });
        });
    });
});
