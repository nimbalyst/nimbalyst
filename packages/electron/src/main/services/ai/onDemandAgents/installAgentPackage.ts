import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { createWriteStream, promises as fs } from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';

export interface AgentPackage {
  version: string;
  /** npm tarball. */
  url: string;
  /** npm integrity string, `sha512-<base64>`. */
  integrity: string;
}

/**
 * Download, verify and unpack an agent into `destDir` (`<agent>/<version>`), then
 * delete the agent's other versions. `destDir` only ever appears complete.
 */
export async function installAgentPackage(
  agent: AgentPackage,
  destDir: string,
  options: { fetch: typeof fetch; onProgress: (percent: number) => void },
): Promise<void> {
  const agentDir = path.dirname(destDir);
  await fs.mkdir(agentDir, { recursive: true });
  const workDir = await fs.mkdtemp(path.join(agentDir, '.partial-'));
  try {
    const archive = path.join(workDir, 'package.tgz');
    await download(agent, archive, options);

    const contentDir = path.join(workDir, 'content');
    await fs.mkdir(contentDir);
    await promisify(execFile)('tar', ['-xzf', archive, '-C', contentDir, '--strip-components=1']);
    await fs.rm(destDir, { recursive: true, force: true });
    await fs.rename(contentDir, destDir);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
  for (const name of await fs.readdir(agentDir)) {
    if (name !== path.basename(destDir)) await fs.rm(path.join(agentDir, name), { recursive: true, force: true });
  }
}

async function download(
  agent: AgentPackage,
  file: string,
  { fetch, onProgress }: { fetch: typeof globalThis.fetch; onProgress: (percent: number) => void },
): Promise<void> {
  const response = await fetch(agent.url);
  if (!response.ok || !response.body) throw new Error(`Download failed with status ${response.status}`);
  const total = Number(response.headers.get('content-length'));
  const hash = createHash('sha512');
  let received = 0;
  await pipeline(
    Readable.fromWeb(response.body as never),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        received += chunk.length;
        if (total) onProgress(Math.floor((received / total) * 100));
        yield chunk;
      }
    },
    createWriteStream(file),
  );
  if (`sha512-${hash.digest('base64')}` !== agent.integrity) {
    throw new Error('The download does not match its checksum');
  }
}
