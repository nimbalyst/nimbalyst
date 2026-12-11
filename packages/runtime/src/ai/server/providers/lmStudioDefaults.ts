/**
 * Nimbalyst's default LM Studio server URL. LM Studio's own default port is
 * 1234, but Nimbalyst has defaulted to 8234 since the provider shipped and
 * users who never edited the URL depend on it, so it stays. Every fallback
 * reads this one value so model discovery and chat hit the same server.
 */
export const LMSTUDIO_DEFAULT_BASE_URL = 'http://127.0.0.1:8234';
