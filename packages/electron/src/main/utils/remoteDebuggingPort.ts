// Development builds open the DevTools port for Playwright, on NIMBALYST_CDP_PORT or 9222.
// Packaged builds open it only when NIMBALYST_CDP_PORT asks for it: NODE_ENV is not set
// at runtime in a packaged app, so it cannot tell the two apart.
export function remoteDebuggingPort({
  isPackaged,
  env,
}: {
  isPackaged: boolean;
  env: Record<string, string | undefined>;
}): string | undefined {
  return env.NIMBALYST_CDP_PORT || (isPackaged ? undefined : '9222');
}
