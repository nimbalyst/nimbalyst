import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The SDK's built barrel also exports its Node-only manifest validator, which
// cannot load in jsdom. Resolve the SDK from source, as the repo root config does.
const sdkSource = fileURLToPath(new URL('../../extension-sdk/src', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [{ find: /^@nimbalyst\/extension-sdk$/, replacement: sdkSource }],
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
