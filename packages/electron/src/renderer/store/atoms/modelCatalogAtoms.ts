import { atom } from 'jotai';

/**
 * Bumped when main announces that a provider's model catalog changed outside
 * a read (for example a Codex ACP session reported its models). Model pickers re-read when it changes (#1895). Written only by
 * `store/listeners/modelCatalogListeners.ts`.
 */
export const modelCatalogChangeAtom = atom<{ version: number; provider: string } | null>(null);
