// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { createMainClient } from '@usercurrent/sdk-electron';
import { UserCurrentSink } from '../UserCurrentSink';

vi.mock('../../../utils/logger', () => ({ logger: { analytics: { warn: vi.fn() } } }));
vi.mock('electron', () => ({ app: { getPath: () => '/test', getVersion: () => 'dev' } }));
vi.mock('@usercurrent/sdk-electron', () => ({ createMainClient: vi.fn() }));

it('opens the Production ingest client for a development install', () => {
  new UserCurrentSink('test-install', true);
  expect(createMainClient).toHaveBeenCalledWith(expect.objectContaining({
    endpoint: 'https://edge.usercurrent.com',
    key: 'uc_pub_production_t-jBGYkhcQe2GA62FKjGWUfv',
    appVersion: 'dev',
  }));
});
