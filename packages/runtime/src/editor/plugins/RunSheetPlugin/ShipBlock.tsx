import React, { useMemo, type JSX } from 'react';
import type { NodeKey } from 'lexical';

import { parseShipFence } from '../../../core/runSheet';
import type { RunSheetShipRepo } from '../../../core/runSheetTypes';
import { RunSheetBroken, RunSheetFrame } from './RunSheetShared';

function gateTone(result: string): 'green' | 'red' | 'none' {
  const value = result.trim().toLowerCase();
  if (value === 'green' || value === 'pass' || value === 'passed') return 'green';
  if (value === 'red' || value === 'fail' || value === 'failed') return 'red';
  return 'none';
}

function ShipRow({ repo }: { repo: RunSheetShipRepo }): JSX.Element {
  const { gate, commit, deploy } = repo;
  const tone = gate ? gateTone(gate.result) : 'none';
  const result = tone === 'green' ? 'Checks passed' : tone === 'red' ? 'Checks failed' : gate?.result;
  return (
    <details className="run-sheet-ship-row" data-repo={repo.repo} data-testid="run-sheet-ship-row">
      <summary className="run-sheet-ship-summary">
        <span className="select-text">{repo.repo}</span>
        {result ? <span className={`run-sheet-ship-gate--${tone}`}>{result}</span> : null}
        {commit && commit !== 'none' ? <span className="run-sheet-commit">{commit.replace(/^([a-f0-9]{7})[a-f0-9]{5,}$/i, '$1')}</span> : null}
        {deploy && deploy !== 'n/a' ? <span>Deploy · {deploy}</span> : null}
      </summary>
      <div className="run-sheet-ship-details select-text">
        {gate?.summary ? <div>{gate.summary}</div> : null}
        {gate?.at ? <div>{gate.at}</div> : null}
        {gate?.log ? <div>{gate.log}</div> : null}
        <div>Commit · {commit || 'None yet'}</div>
        <div>Deploy · {deploy || 'n/a'}</div>
      </div>
    </details>
  );
}

export function ShipBlock({
  source,
  nodeKey,
}: {
  source: string;
  nodeKey: NodeKey;
}): JSX.Element {
  const parsed = useMemo(() => parseShipFence(source), [source]);

  if (!parsed.ok) {
    return (
      <RunSheetFrame kind="ship" source={source} nodeKey={nodeKey}>
        <RunSheetBroken kind="ship" source={source} error={parsed.error} />
      </RunSheetFrame>
    );
  }

  const { repos } = parsed.value;
  return (
    <RunSheetFrame kind="ship" source={source} nodeKey={nodeKey} summary={repos.length ? null : 'No repositories yet'}>
      {repos.map((repo) => (
        <ShipRow key={repo.repo} repo={repo} />
      ))}
    </RunSheetFrame>
  );
}
