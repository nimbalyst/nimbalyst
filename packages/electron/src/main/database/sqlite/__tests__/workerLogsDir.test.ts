// @vitest-environment node
import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { workerLogsDirFor } from '../worker/workerLogsDir';

describe('workerLogsDirFor', () => {
  it('puts worker CPU profiles in userData/logs, where the retention pass prunes them', () => {
    const userData = path.join(path.sep, 'Users', 'me', 'Library', 'Application Support', '@nimbalyst', 'electron');
    expect(workerLogsDirFor(path.join(userData, 'sqlite-db'))).toBe(path.join(userData, 'logs'));
  });
});
