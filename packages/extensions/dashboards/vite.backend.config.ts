import { defineConfig } from 'vite';
import { resolve } from 'path';
import { builtinModules } from 'module';

// Backend module bundle. Runs in an Electron utility process (Node), loaded by
// the host's extensionBackendBootstrap via dynamic import. It has no
// third-party dependencies, so the bundle is self-contained in a packaged
// build, where the utility process cannot resolve hoisted node_modules.
export default defineConfig({
  mode: 'production',
  build: {
    lib: {
      entry: resolve(__dirname, 'src/backend.ts'),
      formats: ['es'],
      fileName: () => 'backend.js',
    },
    rollupOptions: {
      external: [/^node:/, ...builtinModules, /^@nimbalyst\//],
      output: { inlineDynamicImports: true },
    },
    target: 'node18',
    outDir: 'dist',
    // The editor build (vite.config.ts) emits index.js here too.
    emptyOutDir: false,
    sourcemap: true,
    minify: false,
  },
});
