export const LATEST_ASTRA = 'openai-codex:astra-latest';

export interface AIModel {
  id: string;
  name: string;
  provider: string;
}

// The SDK's listModels only lists chat models. Use the same enabled agent
// catalog for the document picker and for each scheduled or manual run.
export async function loadModels(): Promise<AIModel[]> {
  const response = await (window as any).electronAPI?.aiGetModels?.();
  if (!response?.success || !response.grouped) throw new Error('Could not load the enabled model catalog.');
  const grouped: Record<string, AIModel[]> = response.grouped;
  return Object.entries(grouped).flatMap(([provider, models]) =>
    models.map(({ id, name }) => ({ id, name, provider })),
  );
}

export function latestAstra(models: AIModel[]): string | undefined {
  return models
    .filter(m => m.provider === 'openai-codex' && /^openai-codex:gpt-\d+(?:\.\d+)*-astra$/.test(m.id))
    .map(m => m.id)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
}
