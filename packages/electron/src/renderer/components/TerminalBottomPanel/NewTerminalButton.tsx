/**
 * NewTerminalButton - `+` opens the preferred shell, the arrow beside it lists
 * the shells detected on this machine.
 */

import React, { useState } from 'react';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { useFloatingMenu, FloatingPortal } from '../../hooks/useFloatingMenu';

export interface PickedShell {
  path: string;
  title: string;
}

interface NewTerminalButtonProps {
  onCreate: (shell?: PickedShell) => void;
}

const SHELL_LABELS: Record<string, string> = {
  pwsh: 'PowerShell 7',
  powershell: 'Windows PowerShell',
  'git-bash': 'Git Bash',
  wsl: 'WSL',
  cmd: 'Command Prompt',
};

const buttonClasses =
  'flex items-center justify-center h-6 p-0 bg-transparent border-none text-[var(--nim-text-muted)] cursor-pointer rounded shrink-0 transition-colors duration-150 hover:bg-[var(--nim-bg-hover)] hover:text-[var(--nim-text)]';

export function NewTerminalButton({ onCreate }: NewTerminalButtonProps) {
  const menu = useFloatingMenu({ placement: 'bottom-start' });
  const [shells, setShells] = useState<PickedShell[] | null>(null);

  // Detected on open rather than on mount: WSL detection spawns processes.
  const toggleMenu = async () => {
    const opening = !menu.isOpen;
    menu.setIsOpen(opening);
    if (!opening) return;
    try {
      const detected = await window.electronAPI.terminal.getAvailableShells();
      setShells(
        detected.map((shell) => ({
          path: shell.path,
          title: SHELL_LABELS[shell.provider ?? shell.name] ?? shell.name,
        }))
      );
    } catch (error: unknown) {
      console.error('[NewTerminalButton] Failed to detect shells:', error);
      setShells([]);
    }
  };

  const pick = (shell: PickedShell) => {
    menu.setIsOpen(false);
    onCreate(shell);
  };

  return (
    <div className="terminal-bottom-panel-new flex items-center shrink-0">
      <button
        className={`terminal-bottom-panel-new-tab w-6 ${buttonClasses}`}
        onClick={() => onCreate()}
        title="New Terminal"
        aria-label="New Terminal"
      >
        <MaterialSymbol icon="add" size={16} />
      </button>
      <button
        ref={menu.refs.setReference}
        {...menu.getReferenceProps()}
        className={`terminal-bottom-panel-new-shell w-4 ${buttonClasses}`}
        onClick={toggleMenu}
        title="Choose terminal type"
        aria-label="Choose terminal type"
        aria-haspopup="menu"
        aria-expanded={menu.isOpen}
      >
        <MaterialSymbol icon="keyboard_arrow_down" size={14} />
      </button>
      {menu.isOpen && (
        <FloatingPortal>
          <div
            ref={menu.refs.setFloating}
            style={{
              ...menu.floatingStyles,
              background: 'var(--nim-bg)',
              border: '1px solid var(--nim-border)',
            }}
            {...menu.getFloatingProps()}
            className="p-1 min-w-[160px] overflow-y-auto rounded-md z-[10000] text-[13px] backdrop-blur-[10px] shadow-[0_4px_12px_rgba(0,0,0,0.15)] dark:shadow-[0_4px_20px_rgba(0,0,0,0.5)]"
            data-testid="terminal-shell-menu"
          >
            {shells === null && (
              <div className="px-3 py-1.5 text-[var(--nim-text-muted)]">Detecting shells…</div>
            )}
            {shells?.length === 0 && (
              <div className="px-3 py-1.5 text-[var(--nim-text-muted)]">No shells detected</div>
            )}
            {shells?.map((shell) => (
              <button
                key={shell.path}
                role="menuitem"
                className="flex w-full items-center gap-2.5 px-3 py-1.5 border-none bg-transparent rounded cursor-pointer text-left text-[13px] transition-colors text-[var(--nim-text)] hover:bg-[var(--nim-bg-hover)]"
                onClick={() => pick(shell)}
              >
                <MaterialSymbol icon="terminal" size={18} />
                <span>{shell.title}</span>
              </button>
            ))}
          </div>
        </FloatingPortal>
      )}
    </div>
  );
}
