/** Release only the row we claimed; session-wide rollback can replay unrelated work. */
export async function releaseUndeliveredClaim(store: {
  releaseClaim?(id: string): Promise<void>;
  fail(id: string, message: string): Promise<void>;
}, id: string): Promise<void> {
  if (store.releaseClaim) await store.releaseClaim(id);
  else await store.fail(id, 'Held report delivery cancelled before dispatch');
}
