/**
 * The desktop's key for a host session, `host:<routeId>:<sessionId>`. The
 * definition is shared with the renderer (`shared/hostSessionKey.ts`); this
 * module keeps the main process's import path and loads nothing else, so the
 * existing remote-session handlers can branch on it without loading the host
 * service.
 */

export { hostSessionKey, isHostSessionKey, parseHostSessionKey } from '../../../shared/hostSessionKey';
