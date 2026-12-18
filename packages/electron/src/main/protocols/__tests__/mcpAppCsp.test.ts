// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { compileMcpAppCsp } from '../mcpAppCsp';

describe('MCP App CSP', () => {
  it('restricts remote servers to secure public hosts while preserving stdio declarations', () => {
    const blocked = [
      'https://127.255.1.2', 'https://[::1]', 'https://localhost', 'https://*.localhost',
      'https://nested.localhost', 'https://10.1.2.3', 'https://172.31.1.1', 'https://192.168.1.1',
      'https://[fd00::1]', 'https://[fc00::1]', 'https://169.254.1.1', 'https://[febf::1]',
      'https://printer.local', 'https://*.printer.local', 'https://*.local', 'https://[::ffff:127.0.0.1]',
      'http://public.example.test', 'ws://public.example.test',
    ];
    const allowed = ['https://*.cdn.example.test', 'wss://public.example.test', 'https://172.32.1.1',
      'https://192.169.1.1', 'https://localhost.example.test', 'https://[fec0::1]'];
    const declaration = { connectDomains: [...blocked, ...allowed], resourceDomains: ['http://assets.example.test', 'https://printer.local'] };
    const remote = compileMcpAppCsp(declaration, 'remote');
    expect(remote.connectDomains).toEqual(allowed);
    expect(remote.resourceDomains).toEqual([]);
    expect(remote.blockedConnectDomains).toEqual(blocked);
    expect(remote.blockedResourceDomains).toEqual(declaration.resourceDomains);
    const local = compileMcpAppCsp(declaration, 'stdio');
    expect(local.connectDomains).toEqual(declaration.connectDomains.map(source =>
      source === 'https://[::ffff:127.0.0.1]' ? 'https://[::ffff:7f00:1]' : source));
    expect(local.resourceDomains).toEqual(declaration.resourceDomains);
    expect(local.blockedConnectDomains).toEqual([]);
  });

  it('blocks shared address space and unspecified addresses for remote apps only', () => {
    const blocked = ['https://100.64.0.0', 'https://100.127.255.255', 'https://[::ffff:100.64.0.1]',
      'https://0.0.0.0', 'https://[::]', 'https://[::ffff:0.0.0.0]', 'https://[::ffff:0:0]'];
    const allowed = ['https://100.63.255.255', 'https://100.128.0.0', 'https://[::ffff:0.0.0.1]'];
    const sources = [...blocked, ...allowed];
    const remote = compileMcpAppCsp({ connectDomains: sources, resourceDomains: sources }, 'remote');
    expect(remote.blockedConnectDomains).toEqual(blocked);
    expect(remote.blockedResourceDomains).toEqual(blocked);
    expect(remote.connectDomains).toEqual(['https://100.63.255.255', 'https://100.128.0.0', 'https://[::ffff:0:1]']);
    const stdio = compileMcpAppCsp({ connectDomains: sources, resourceDomains: sources }, 'stdio');
    expect(stdio.blockedConnectDomains).toEqual([]);
    expect(stdio.blockedResourceDomains).toEqual([]);
    expect(stdio.connectDomains).toEqual([
      'https://100.64.0.0', 'https://100.127.255.255', 'https://[::ffff:6440:1]',
      'https://0.0.0.0', 'https://[::]', 'https://[::ffff:0:0]',
      'https://100.63.255.255', 'https://100.128.0.0', 'https://[::ffff:0:1]',
    ]);
    expect(stdio.resourceDomains).toEqual(stdio.connectDomains);
  });

  it('keeps exact hosts, wildcard subdomains, explicit schemes and ports', () => {
    const compiled = compileMcpAppCsp({
      connectDomains: ['http://127.0.0.1:5273', 'https://api.example.test', 'ws://localhost:1234',
        'wss://*.example.test:9443', 'https://api.example.test'],
      resourceDomains: ['https://*.cdn.example.test:444', 'http://localhost:2020', 'wss://unused.test'],
    }, 'stdio');
    expect(compiled.connectDomains).toEqual(['http://127.0.0.1:5273', 'https://api.example.test',
      'ws://localhost:1234', 'wss://*.example.test:9443']);
    expect(compiled.resourceDomains).toEqual(['https://*.cdn.example.test:444', 'http://localhost:2020']);
    expect(compiled.header).toContain("connect-src http://127.0.0.1:5273 https://api.example.test ws://localhost:1234 wss://*.example.test:9443;");
    expect(compiled.header).toContain("script-src 'unsafe-inline' blob: https://*.cdn.example.test:444 http://localhost:2020;");
    expect(compiled.header).not.toContain(' https://cdn.example.test');
  });

  it('discards malformed tokens, paths, bare schemes and injected directives', () => {
    const invalid = ['*', '*.a.test', "'self'", "'unsafe-inline'", 'https:', 'http://', 'wss:',
      'data:', 'blob:', 'file://local', 'nim-preview://workspace', 'https://safe.test; script-src *',
      'https://a.test,https://b.test', 'https://a.test/path', 'https://a.test?query', 'https://a.test#hash',
      'https://a.test@other.test', 'https://a.test\n', 'https://foo.*.test', 'http://127.0.0.1:99999',
      'https://*.127.0.0.1', 'https://a.test:*', 'https://a.test:0', 1, null];
    expect(compileMcpAppCsp({ connectDomains: invalid, resourceDomains: invalid })).toEqual(compileMcpAppCsp(undefined));
  });

  it('provides local sources only in host-chosen directives and never combines none with sources', () => {
    const compiled = compileMcpAppCsp({ connectDomains: [], resourceDomains: [] });
    expect(compiled.header).toContain("connect-src 'none';");
    expect(compiled.header).toContain('img-src data: blob:;');
    expect(compiled.header).toContain("sandbox allow-scripts;");
    expect(compiled.header).toContain("frame-src 'none';");
    for (const directive of compiled.header.split(';')) {
      if (directive.includes("'none'")) expect(directive.trim().split(' ')).toHaveLength(2);
    }
  });
});
