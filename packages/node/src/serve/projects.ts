/**
 * The directories this host serves, keyed by an opaque `prj_` id minted at
 * registration. A registered directory is used in place: nothing is cloned,
 * fetched or checked out, and the sandbox workspace mapping is untouched.
 *
 * Registration is idempotent by canonical real path, so two clients that
 * register `~/src/app` and a symlink to it get the same project.
 */

import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

export interface RegisteredProject {
  projectId: string;
  /** Canonical real path on this host. */
  path: string;
  name: string;
  registeredAt: number;
}

export interface ProjectRegistry {
  register(inputPath: string): { project: RegisteredProject; created: boolean };
  get(projectId: string): RegisteredProject | null;
  findByPath(realPath: string): RegisteredProject | null;
  /** Registration order, `limit` per page from an opaque cursor. */
  list(cursor: string | undefined, limit: number): { projects: RegisteredProject[]; nextCursor?: string };
}

export class ProjectPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectPathError';
  }
}

const REGISTRY_FILE = 'projects.json';

export function createProjectRegistry(stateDir: string): ProjectRegistry {
  const file = path.join(stateDir, REGISTRY_FILE);

  function read(): RegisteredProject[] {
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { projects?: RegisteredProject[] };
    return Array.isArray(parsed.projects) ? parsed.projects : [];
  }

  function write(projects: RegisteredProject[]): void {
    // Written beside and renamed over, so a crash leaves the old registry or
    // the new one, never a truncated file.
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  }

  return {
    register(inputPath: string) {
      if (!path.isAbsolute(inputPath)) throw new ProjectPathError('The project path must be absolute on the host.');
      let real: string;
      try {
        real = realpathSync(inputPath);
        if (!statSync(real).isDirectory()) throw new ProjectPathError(`${inputPath} is not a directory on this host.`);
        accessSync(real, constants.R_OK | constants.X_OK);
      } catch (error) {
        if (error instanceof ProjectPathError) throw error;
        throw new ProjectPathError(`${inputPath} is not a readable directory on this host.`);
      }
      const projects = read();
      const existing = projects.find((project) => project.path === real);
      if (existing) return { project: existing, created: false };
      const project: RegisteredProject = { projectId: `prj_${randomUUID()}`, path: real, name: path.basename(real), registeredAt: Date.now() };
      write([...projects, project]);
      return { project, created: true };
    },
    get: (projectId) => read().find((project) => project.projectId === projectId) ?? null,
    findByPath: (realPath) => read().find((project) => project.path === realPath) ?? null,
    list(cursor, limit) {
      const all = read();
      const start = cursor ? Math.max(0, Number.parseInt(cursor, 10) || 0) : 0;
      const projects = all.slice(start, start + limit);
      const next = start + projects.length;
      return { projects, ...(next < all.length ? { nextCursor: String(next) } : {}) };
    },
  };
}
