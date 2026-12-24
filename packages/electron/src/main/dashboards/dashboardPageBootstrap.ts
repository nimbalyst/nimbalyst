/**
 * The host script placed at the start of a dashboard's <head>. It defines
 * `window.nimbalystDashboard` with the plan's two operations and talks only to
 * the parent window through postMessage. It carries no data, token or path;
 * the host renderer accepts its messages only from this frame's own window and
 * main decides what, if anything, comes back.
 *
 * The digest that grants bind to covers the authored bytes only. This script
 * is the same constant for every dashboard.
 */
import { defaultTreeAdapter, parse } from 'parse5';
import { DASHBOARD_PAGE_CHANNEL } from '../../shared/dashboardView';
import { NO_WEBRTC_JS } from '../protocols/noWebRtc';

// Plain ES5; must not contain a closing script tag.
const BOOTSTRAP = `${NO_WEBRTC_JS}
(function () {
  'use strict';
  var host = window.parent;
  if (host === window) return;
  var CHANNEL = ${JSON.stringify(DASHBOARD_PAGE_CHANNEL)};
  var pending = new Map();
  var subscribers = new Map();
  var nextId = 1;
  var UNAVAILABLE = { status: 'unavailable' };
  function send(message) { message.channel = CHANNEL; host.postMessage(message, '*'); }
  window.addEventListener('message', function (event) {
    if (event.source !== host) return;
    var data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.type === 'result') {
      var settle = pending.get(data.id);
      if (settle) { pending.delete(data.id); settle(data.snapshot || UNAVAILABLE); }
    } else if (data.type === 'update') {
      var list = subscribers.get(data.alias);
      if (!list) return;
      list.slice().forEach(function (callback) {
        try { callback(data.snapshot || UNAVAILABLE); } catch (error) { setTimeout(function () { throw error; }, 0); }
      });
    }
  });
  var api = Object.freeze({
    read: function (alias) {
      return new Promise(function (resolve) {
        var id = nextId++;
        pending.set(id, resolve);
        send({ type: 'read', id: id, alias: String(alias) });
      });
    },
    subscribe: function (alias, callback) {
      if (typeof callback !== 'function') throw new TypeError('subscribe needs a callback');
      var name = String(alias);
      var list = subscribers.get(name);
      if (!list) { list = []; subscribers.set(name, list); send({ type: 'subscribe', alias: name }); }
      list.push(callback);
      var active = true;
      return function unsubscribe() {
        if (!active) return;
        active = false;
        var index = list.indexOf(callback);
        if (index >= 0) list.splice(index, 1);
        if (!list.length && subscribers.get(name) === list) { subscribers.delete(name); send({ type: 'unsubscribe', alias: name }); }
      };
    }
  });
  Object.defineProperty(window, 'nimbalystDashboard', { value: api, enumerable: true });
})();`;

export const DASHBOARD_PAGE_BOOTSTRAP = `<script>${BOOTSTRAP}</script>`;

/** Insert the bootstrap at the start of <head> (or after <html> or the doctype), keeping the authored text intact. */
export function withDashboardBootstrap(html: string): string {
  const start = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  const document = parse(html.slice(start), { sourceCodeLocationInfo: true });
  const root = document.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === 'head');
  const doctype = document.childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const offset = start + (head?.sourceCodeLocation?.startTag?.endOffset
    ?? root?.sourceCodeLocation?.startTag?.endOffset
    ?? doctype?.sourceCodeLocation?.endOffset ?? 0);
  return html.slice(0, offset) + DASHBOARD_PAGE_BOOTSTRAP + html.slice(offset);
}
