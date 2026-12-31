import { useCallback, useEffect, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import type { CliAgentId } from '@nimbalyst/runtime/ai/server/customCliPath';
import { CLI_AGENTS } from '../../../../../shared/cliAgents';
import { settingAtom } from '../../../../store/atoms/settingAtomFamily';

export interface AgentCli {
  status: 'checking' | 'installed' | 'missing';
  version?: string;
  /** Where the CLI was found. */
  path?: string;
  check: () => Promise<void>;
}

export type CustomCliPath = [path: string, save: (path: string) => void];

/** An agent's custom CLI path, which applies to all projects. */
export function useCustomCliPath(agentId: CliAgentId): CustomCliPath {
  const [path, setPath] = useAtom(settingAtom(CLI_AGENTS[agentId].pathSetting));
  return [path, (next) => { void setPath(next); }];
}

/** Looks up an agent's CLI: the one at `customPath`, else the first one installed. */
export function useAgentCli(agentId: CliAgentId, customPath: string): AgentCli {
  const [found, setFound] = useState<{ installed: boolean; version?: string; path?: string } | null>(null);
  // Checks overlap; only the newest one may set the state.
  const requestSeq = useRef(0);
  const check = useCallback(async () => {
    const seq = ++requestSeq.current;
    const result = await window.electronAPI.invoke('cli:checkInstallation', agentId, customPath || undefined).catch(() => null);
    if (seq === requestSeq.current) setFound(result ?? { installed: false });
  }, [agentId, customPath]);

  useEffect(() => {
    setFound(null);
    void check();
  }, [check]);

  const missing = found?.installed === false;
  useEffect(() => {
    if (!missing) return;
    // The user installs from a terminal; pick it up when they come back.
    const onFocus = () => void check();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [missing, check]);

  return {
    status: !found ? 'checking' : found.installed ? 'installed' : 'missing',
    version: found?.version === 'unknown' ? undefined : found?.version,
    path: found?.path,
    check,
  };
}
