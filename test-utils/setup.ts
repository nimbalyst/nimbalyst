import { vi, describe, it, test, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as dotenv from 'dotenv';
import * as path from 'path';
// Load environment variables from .env file
dotenv.config({ path: path.resolve(__dirname, '../.env') });

// Test fixtures commit to scratch repos with the plain `git` binary, which
// inherits this env. A developer's global `commit.gpgsign=true` otherwise makes
// every fixture commit need gpg, and gpg cannot reach ~/.gnupg from a sandboxed
// agent shell, so those tests fail with "gpg failed to sign the data". Appended
// after any entries already in the env so existing overrides keep their slots.
{
  const base = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  const overrides: Array<[string, string]> = [
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
  ];
  overrides.forEach(([key, value], i) => {
    process.env[`GIT_CONFIG_KEY_${base + i}`] = key;
    process.env[`GIT_CONFIG_VALUE_${base + i}`] = value;
  });
  process.env.GIT_CONFIG_COUNT = String(base + overrides.length);
}

// Make vitest globals available globally
(global as any).describe = describe;
(global as any).it = it;
(global as any).test = test;
(global as any).expect = expect;
(global as any).beforeEach = beforeEach;
(global as any).afterEach = afterEach;
(global as any).beforeAll = beforeAll;
(global as any).afterAll = afterAll;
(global as any).vi = vi;

// Mock window.matchMedia if not available
if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(), // deprecated
    removeListener: vi.fn(), // deprecated
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

// Mock IntersectionObserver if not available
if (typeof window !== 'undefined' && !window.IntersectionObserver) {
  // @ts-ignore
  window.IntersectionObserver = class IntersectionObserver {
    constructor() {}
    disconnect() {}
    observe() {}
    unobserve() {}
    takeRecords() {
      return [];
    }
  };
}

// Mock ResizeObserver if not available  
if (typeof window !== 'undefined' && !window.ResizeObserver) {
  // @ts-ignore
  window.ResizeObserver = class ResizeObserver {
    constructor() {}
    disconnect() {}
    observe() {}
    unobserve() {}
  };
}

// Mermaid and other SVG tooling rely on getBBox, which jsdom does not implement.
if (typeof window !== 'undefined' && typeof SVGElement !== 'undefined' && !(SVGElement.prototype as any).getBBox) {
  (SVGElement.prototype as any).getBBox = function() {
    const text = (this as SVGElement).textContent || '';
    return {
      x: 0,
      y: 0,
      width: Math.max(1, text.length * 8),
      height: 16,
    };
  };
}

// Mock CSS imports
vi.mock('*.css', () => ({}));
