import { defaultSessionRequestGuards } from './defaultSessionRequestGuards';

// YouTube's player refuses to load without a Referer ("Error 153"), and a
// packaged window loads from `file://`, which sends none. The value names the
// app only: nothing about the user or the document.
const APP_REFERRER = 'https://com.nimbalyst.electron';
const PLAYER_PREFIX = 'https://www.youtube-nocookie.com/embed/';

export function registerEmbedPlayerReferrer(): void {
  defaultSessionRequestGuards.beforeSendHeaders('embed-player-referrer', {
    urls: [`${PLAYER_PREFIX}*`],
    // The registry's filter is the union of every guard's URLs, so match here too.
    matches: (url) => url.startsWith(PLAYER_PREFIX),
    shouldCancel: () => false,
    headers: ({ resourceType, requestHeaders }) =>
      resourceType === 'subFrame' && !requestHeaders.Referer ? { Referer: APP_REFERRER } : null,
  });
}
