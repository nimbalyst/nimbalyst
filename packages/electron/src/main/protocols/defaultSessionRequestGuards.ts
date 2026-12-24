import { session } from 'electron';

interface RequestDetails {
  id: number;
  url: string;
}

interface RequestFilter {
  urls: string[];
  matches?: (url: string) => boolean;
}

interface BlockingGuard<Details> extends RequestFilter {
  shouldCancel: (details: Details) => boolean | Promise<boolean>;
  /** Request headers to set. Only `beforeSendHeaders` applies them. */
  headers?: (details: Details) => Record<string, string> | null;
}

interface TerminalObserver extends RequestFilter {
  observe: (details: RequestDetails) => void;
}

type BlockingResponse = { cancel?: boolean; requestHeaders?: Record<string, string> };
type BlockingListener<Details> = (details: Details, callback: (response: BlockingResponse) => void) => void;
type SendHeadersDetails = RequestDetails & { resourceType: string; requestHeaders: Record<string, string> };
type InstallListener<Listener> = (filter: Electron.WebRequestFilter, listener: Listener | null) => void;

function makeRegistry<Guard extends RequestFilter>(apply: (guards: Guard[], urls: string[]) => void) {
  const guards = new Map<string, Guard>();
  let installed = false;
  function update() {
    const active = [...guards.values()].filter(guard => guard.urls.length > 0);
    if (!active.length && !installed) return;
    apply(active, [...new Set(active.flatMap(guard => guard.urls))]);
    installed = active.length > 0;
  }
  return (name: string, guard: Guard) => {
    if (guards.has(name)) throw new Error(`Default-session request guard already registered: ${name}`);
    guards.set(name, guard);
    if (guard.urls.length) update();
    return (urls: string[]) => {
      if (urls.length === guard.urls.length && urls.every((url, index) => url === guard.urls[index])) return;
      guard.urls = urls;
      update();
    };
  };
}

function blocking<Details extends RequestDetails>(install: InstallListener<BlockingListener<Details>>) {
  return makeRegistry<BlockingGuard<Details>>((guards, urls) => install({ urls }, urls.length ? (details, callback) => {
    const matching = guards.filter(guard => guard.matches?.(details.url) !== false);
    const check = (index: number): void => {
      const guard = matching[index];
      if (!guard) {
        const patch: Record<string, string> = {};
        for (const each of matching) Object.assign(patch, each.headers?.(details));
        const { requestHeaders } = details as Partial<SendHeadersDetails>;
        callback(Object.keys(patch).length ? { requestHeaders: { ...requestHeaders, ...patch } } : {});
        return;
      }
      const result = guard.shouldCancel(details);
      const next = (cancel: boolean) => {
        if (cancel) callback({ cancel: true });
        else check(index + 1);
      };
      if (typeof result === 'boolean') next(result);
      else void result.then(next, () => callback({ cancel: true }));
    };
    check(0);
  } : null));
}

function terminal(install: InstallListener<(details: RequestDetails) => void>) {
  return makeRegistry<TerminalObserver>((guards, urls) => install({ urls }, urls.length ? details => {
    for (const guard of guards) if (guard.matches?.(details.url) !== false) guard.observe(details);
  } : null));
}

// Electron keeps only one listener per event. Default-session guards attach
// here so their filters and callbacks don't replace one another.
export const defaultSessionRequestGuards = {
  beforeRequest: blocking<Electron.OnBeforeRequestListenerDetails>((filter, listener) => {
    const request = session.defaultSession.webRequest;
    if (listener) request.onBeforeRequest(filter, listener);
    else request.onBeforeRequest(null);
  }),
  beforeSendHeaders: blocking<SendHeadersDetails>((filter, listener) => {
    const request = session.defaultSession.webRequest;
    if (listener) request.onBeforeSendHeaders(filter, listener);
    else request.onBeforeSendHeaders(null);
  }),
  headersReceived: blocking<RequestDetails>((filter, listener) => {
    const request = session.defaultSession.webRequest;
    if (listener) request.onHeadersReceived(filter, listener);
    else request.onHeadersReceived(null);
  }),
  completed: terminal((filter, listener) => {
    const request = session.defaultSession.webRequest;
    if (listener) request.onCompleted(filter, listener);
    else request.onCompleted(null);
  }),
  errorOccurred: terminal((filter, listener) => {
    const request = session.defaultSession.webRequest;
    if (listener) request.onErrorOccurred(filter, listener);
    else request.onErrorOccurred(null);
  }),
};
