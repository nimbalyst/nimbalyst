import { atom } from 'jotai';
import { atomFamily } from 'jotai-family';

/** Invalidates the renderer's main-owned wait list for this session. */
export const extensionToolWaitsRevisionAtom = atomFamily((_sessionId: string) => atom(0));
