import { existsSync, lstatSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { findConfigFile } from './config-loader.js';

export const COMPILER_CONFIG_FILENAME = 'twee-ts.config.json';
const PROJECT_ROOT_MARKERS = ['package.json', '.git', COMPILER_CONFIG_FILENAME];
const EXCLUDED_DIRS = ['node_modules', 'dist', 'build'];

/** Find the closest project marker, or use the supplied fallback directory. */
export function findProjectRoot(dir: string, fallback = dir): string {
  for (let search = dir; ; search = dirname(search)) {
    if (findConfigFile(search) || PROJECT_ROOT_MARKERS.some(marker => existsSync(join(search, marker)))) return search;
    if (dirname(search) === search) return fallback;
  }
}

/** Whether `path` is `dir` or lies inside it (whole segments, not a string prefix). */
export function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Skip hidden entries, dependencies and build output during implicit discovery. */
export function isExcludedProjectFile(path: string, root?: string): boolean {
  return (root ? relative(root, path) : path).split(/[\\/]/).some(segment =>
    EXCLUDED_DIRS.includes(segment) || (segment.startsWith('.') && segment !== '.' && segment !== '..'));
}

/** Whether the path can be reached from the scan root without following symbolic links. */
export function canDiscoverProjectPath(path: string, root: string, allowMissing = false): boolean {
  let current = resolve(root);
  try {
    for (const segment of relative(root, path).split(sep)) {
      current = resolve(current, segment);
      if (lstatSync(current).isSymbolicLink()) return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return allowMissing;
    if (['ENOTDIR', 'EACCES', 'EPERM'].includes(code ?? '')) return false;
    throw error;
  }
  return true;
}
