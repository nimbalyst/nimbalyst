import type { AIModel } from './server/types';

// Only a standalone numeric version in the last path component is removable.
// Keep namespaces, sizes (32b), context windows (1m) and variants intact.
// A trailing build date breaks ties within a version, never across versions.
const VERSION = /-(\d{1,3}(?:[.-]\d{1,3})*)(?=-|$)/;

function versionedModel(id: string) {
  const start = Math.max(id.lastIndexOf('/'), id.lastIndexOf(':')) + 1;
  const leaf = id.slice(start);
  const date = /-(\d{8})$/.exec(leaf);
  const base = date ? leaf.slice(0, date.index) : leaf;
  const version = VERSION.exec(base);
  if (!version || !version.index) return;
  const family = base.replace(VERSION, '');
  if (VERSION.test(family)) return; // Multiple distinct version positions are ambiguous.
  return {
    id: id.slice(0, start) + family,
    version: version[1].split(/[.-]/).map(Number),
    date: Number(date?.[1] ?? 0),
  };
}

type Version = NonNullable<ReturnType<typeof versionedModel>>;

function compare(a: Version, b: Version): number {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const difference = (a.version[i] ?? 0) - (b.version[i] ?? 0);
    if (difference) return difference;
  }
  return a.date - b.date;
}

// Claude Agent already defines native versionless variants and custom model
// names. They must go through its own variant parser unchanged.
export function canSelectFamily(provider: string, id: string): boolean {
  return provider !== 'claude-code' && provider !== 'claude-code-cli' && !versionedModel(id);
}

/** Use the same family index for menus and execution. A provider's own ID always wins. */
export function modelFamilies(catalog: readonly AIModel[], enabled: (model: AIModel) => boolean) {
  const exact = new Set(catalog.map(m => m.id));
  const families = new Map<string, { model: AIModel; version: Version } | undefined>();
  for (const model of catalog) {
    if (!model.id.startsWith(model.provider + ':') || model.resolvedModelId) continue;
    const version = versionedModel(model.id);
    if (!version || exact.has(version.id) || !canSelectFamily(model.provider, version.id)) continue;
    if (!families.has(version.id)) families.set(version.id, undefined);
    if (model.unavailable || model.status === 'deprecated' || !enabled(model)) continue;
    const best = families.get(version.id);
    if (!best || compare(version, best.version) > 0) families.set(version.id, { model, version });
  }
  return families;
}

export function withModelFamilies(catalog: readonly AIModel[], enabled: (model: AIModel) => boolean): AIModel[] {
  const models = catalog.filter(enabled);
  for (const [id, best] of modelFamilies(catalog, enabled)) {
    if (best) models.push({ ...best.model, id, name: `Latest (${best.model.name})`, resolvedModelId: best.model.id });
  }
  return models;
}
