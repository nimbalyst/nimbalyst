import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

export function acceptsMcpAppMessage(
  event: Pick<MessageEvent, 'origin' | 'source'>,
  source: Window,
  active: boolean,
): boolean {
  return active && event.source === source && event.origin === 'null';
}

/** The WindowProxy survives navigation; a retired grant cannot send or receive. */
export function createMcpAppTransport(source: Window, active: () => boolean): Transport {
  const receive = (event: MessageEvent) => {
    if (!acceptsMcpAppMessage(event, source, active()) || event.data?.jsonrpc !== '2.0') return;
    const parsed = JSONRPCMessageSchema.safeParse(event.data);
    if (parsed.success) transport.onmessage?.(parsed.data);
  };
  const transport: Transport = {
    async start() {
      window.addEventListener('message', receive);
    },
    async send(message) {
      if (!active()) throw new Error('MCP App frame was revoked');
      source.postMessage(message, '*');
    },
    async close() {
      window.removeEventListener('message', receive);
      transport.onclose?.();
    },
  };
  return transport;
}

const clips = (overflow: string) => ['auto', 'scroll', 'hidden', 'clip', 'overlay'].includes(overflow);

function framePosition(anchor: HTMLElement) {
  if (!anchor.isConnected || anchor.checkVisibility?.({ visibilityProperty: true }) === false) return null;
  const rect = anchor.getBoundingClientRect();
  let top = Math.max(0, rect.top);
  let left = Math.max(0, rect.left);
  let right = Math.min(window.innerWidth, rect.right);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  for (let ancestor = anchor.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    if (!clips(style.overflowX || style.overflow) && !clips(style.overflowY || style.overflow)) continue;
    const bounds = ancestor.getBoundingClientRect();
    if (clips(style.overflowX || style.overflow)) {
      left = Math.max(left, bounds.left + ancestor.clientLeft);
      right = Math.min(right, bounds.left + ancestor.clientLeft + ancestor.clientWidth);
    }
    if (clips(style.overflowY || style.overflow)) {
      top = Math.max(top, bounds.top + ancestor.clientTop);
      bottom = Math.min(bottom, bounds.top + ancestor.clientTop + ancestor.clientHeight);
    }
  }
  if (!anchor.isConnected || rect.width <= 0 || rect.height <= 0 || left >= right || top >= bottom) {
    return null;
  }
  return {
    display: 'block',
    left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`,
    clipPath: `inset(${top - rect.top}px ${rect.right - right}px ${rect.bottom - bottom}px ${left - rect.left}px)`,
  };
}

export type McpAppFramePosition = ReturnType<typeof framePosition>;

interface WatchedAnchor {
  anchor: HTMLElement;
  observe: (position: McpAppFramePosition) => void;
}

const pendingPositions = new Set<WatchedAnchor>();
let positionFrame: number | undefined;

function schedulePosition(watch: WatchedAnchor): void {
  pendingPositions.add(watch);
  if (positionFrame !== undefined) return;
  positionFrame = requestAnimationFrame(() => {
    positionFrame = undefined;
    // Read all positions before updating the iframe styles.
    const positions = [...pendingPositions].map(watch => ({ watch, position: framePosition(watch.anchor) }));
    pendingPositions.clear();
    for (const { watch, position } of positions) watch.observe(position);
  });
}

/** Scroll clipping must update even when the iframe has been retired and the
 * still-mounted virtual row is waiting to come back into view. */
export function watchMcpAppAnchor(anchor: HTMLElement, observe: (position: McpAppFramePosition) => void): () => void {
  const watch = { anchor, observe };
  const schedule = () => schedulePosition(watch);
  const onScroll = ({ target }: Event) => {
    if (target === window || target === document || (target instanceof Element && target !== anchor && target.contains(anchor))) {
      schedule();
    }
  };
  const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
  const intersection = typeof IntersectionObserver === 'undefined' ? undefined : new IntersectionObserver(schedule);
  resize?.observe(anchor);
  intersection?.observe(anchor);
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', onScroll, true);
  observe(framePosition(anchor));
  return () => {
    resize?.disconnect();
    intersection?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', onScroll, true);
    pendingPositions.delete(watch);
    if (!pendingPositions.size && positionFrame !== undefined) {
      cancelAnimationFrame(positionFrame);
      positionFrame = undefined;
    }
  };
}

/** Moving an iframe to another DOM parent reloads its document. Keep its node
 * in the window and position it against the current virtual row's anchor. */
export function mountMcpAppFrame(title: string, start: (frame: HTMLIFrameElement) => void) {
  const iframe = document.createElement('iframe');
  iframe.title = title;
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.referrerPolicy = 'no-referrer';
  // Overlay the transcript surface. Floating transcript actions and composer
  // menus use their existing higher chrome/popover layers.
  Object.assign(iframe.style, { display: 'none', position: 'fixed', border: '0', zIndex: '1' });
  document.body.appendChild(iframe);
  start(iframe);
  return {
    iframe,
    position(position: McpAppFramePosition) {
      if (position) Object.assign(iframe.style, position);
      else iframe.style.display = 'none';
    },
    dispose() {
      iframe.remove();
    },
  };
}

const MAX_WHEEL_DELTA = 10_000;

/** The app's frame floats over the transcript in document.body, so a wheel the
 * app does not use never chains to the transcript. The shell forwards it; this
 * applies it to the card's nearest vertical scroller. */
export function scrollFromMcpAppWheel(anchor: HTMLElement | undefined, data: unknown): void {
  const message = data as { deltaY?: unknown; deltaMode?: unknown } | null;
  const deltaY = message?.deltaY;
  if (!anchor?.isConnected || typeof deltaY !== 'number' || !Number.isFinite(deltaY)) return;
  for (let scroller = anchor.parentElement; scroller; scroller = scroller.parentElement) {
    if (!/(auto|scroll|overlay)/.test(getComputedStyle(scroller).overflowY)) continue;
    // deltaMode 1 is lines, 2 is pages; Chromium wheels are almost always pixels.
    const unit = message?.deltaMode === 1 ? 16 : message?.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollTop += Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, deltaY * unit));
    return;
  }
}
