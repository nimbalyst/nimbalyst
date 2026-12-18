import { isIP, isIPv4 } from 'node:net';

interface CompiledMcpAppCsp {
  connectDomains: string[];
  resourceDomains: string[];
  blockedConnectDomains: string[];
  blockedResourceDomains: string[];
  header: string;
}

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_SOURCE = new RegExp(
  `^(https?|wss?)://(\\*\\.)?(\\[[a-f0-9:.]+\\]|${DNS_LABEL}(?:\\.${DNS_LABEL})*)(?::([0-9]{1,5}))?$`, 'i',
);

function privateIPv4(first: number, second: number): boolean {
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 169 && second === 254)
    || (first === 100 && second >= 64 && second <= 127);
}

export function isBlockedMcpAppHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'local' || host.endsWith('.local')
      || host === '0.0.0.0' || host === '[::]' || host === '[::ffff:0:0]') return true;
  if (isIPv4(host)) {
    const [first, second] = host.split('.').map(Number);
    return privateIPv4(first, second);
  }
  if (!host.startsWith('[')) return false;
  if (host === '[::1]') return true;
  // WHATWG URL canonicalizes embedded IPv4 to two hexadecimal groups.
  const mapped = /^\[::ffff:([a-f0-9]+):[a-f0-9]+\]$/.exec(host);
  if (mapped) {
    const group = Number.parseInt(mapped[1], 16);
    return privateIPv4(group >> 8, group & 255);
  }
  const group = Number.parseInt(host.slice(1).split(':')[0], 16);
  return (group & 0xfe00) === 0xfc00 || (group & 0xffc0) === 0xfe80;
}

/** The session resolver returns unbracketed IP addresses in arbitrary notation. */
export function isPublicMcpAppAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !isBlockedMcpAppHost(address);
  if (version !== 6 || address.includes('%')) return false;
  return !isBlockedMcpAppHost(new URL(`https://[${address}]`).hostname);
}

function compileSources(value: unknown, connect: boolean, remote: boolean) {
  const sources = new Set<string>();
  const blocked = new Set<string>();
  for (const source of Array.isArray(value) ? value : []) {
    if (typeof source !== 'string' || source.length > 300 || /\s/.test(source)) continue;
    const match = HOST_SOURCE.exec(source);
    if (!match) continue;
    const [, rawScheme, wildcard, rawHost, port] = match;
    const scheme = rawScheme.toLowerCase();
    if (!connect && scheme.startsWith('ws')) continue;
    if (port && (+port === 0 || +port > 65535)) continue;
    try {
      const host = new URL(`${scheme}://${rawHost}`).hostname;
      // Reject host aliases such as shortened IPv4 and numeric/hex forms.
      if (host !== rawHost.toLowerCase() && !rawHost.startsWith('[')) continue;
      if (wildcard && (host.startsWith('[') || /^[\d.]+$/.test(host) ||
          (!host.includes('.') && host !== 'localhost' && host !== 'local'))) continue;
      if (remote && (scheme === 'http' || scheme === 'ws' || isBlockedMcpAppHost(host))) {
        blocked.add(source);
        continue;
      }
      sources.add(`${scheme}://${wildcard ?? ''}${host}${port ? `:${Number(port)}` : ''}`);
    } catch {
      // A syntactically host-shaped string can still be an invalid IP address.
    }
  }
  return { allowed: [...sources], blocked: [...blocked] };
}

function directive(name: string, sources: readonly string[] = []): string {
  return `${name} ${sources.length ? sources.join(' ') : "'none'"}`;
}

export function compileMcpAppCsp(
  declaration: Record<string, unknown> | undefined,
  transport: 'stdio' | 'remote' = 'remote',
): CompiledMcpAppCsp {
  const remote = transport === 'remote';
  const { allowed: connectDomains, blocked: blockedConnectDomains } = compileSources(declaration?.connectDomains, true, remote);
  const { allowed: resourceDomains, blocked: blockedResourceDomains } = compileSources(declaration?.resourceDomains, false, remote);
  const header = [
    'sandbox allow-scripts',
    directive('default-src'),
    directive('script-src', ["'unsafe-inline'", 'blob:', ...resourceDomains]),
    directive('style-src', ["'unsafe-inline'", ...resourceDomains]),
    directive('img-src', ['data:', 'blob:', ...resourceDomains]),
    directive('font-src', ['data:', ...resourceDomains]),
    directive('media-src', ['data:', 'blob:', ...resourceDomains]),
    directive('connect-src', connectDomains),
    directive('frame-src'),
    directive('worker-src'),
    directive('object-src'),
    directive('form-action'),
    directive('base-uri'),
  ].join('; ') + ';';
  return { connectDomains, resourceDomains, blockedConnectDomains, blockedResourceDomains, header };
}
