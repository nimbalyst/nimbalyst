# Runtime Package

Core runtime logic for Nimbalyst — AI provider implementations and shared services that work across Electron and Capacitor (mobile) platforms.

## Package Placement

Put React components in this package if they might be used by the mobile app. Components specific to Electron go in the `electron` package.

For provider behavior see [AI_PROVIDER_TYPES.md](../../docs/AI_PROVIDER_TYPES.md). Packaged binary lookup is exercised by [codexBinaryPath.test.ts](src/ai/server/providers/codex/__tests__/codexBinaryPath.test.ts).

Use deep imports for runtime APIs used from Electron main or preload.
