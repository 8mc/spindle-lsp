import { readdir } from 'node:fs';
import { dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { glob } from 'glob';
import type { Path } from 'glob';

import { canDiscoverProjectPath, findProjectRoot, isExcludedProjectFile, isWithin } from './project-root.js';
import { compareSourcePaths } from './source-order.js';
import { isRegularFile, readRegularFile } from './regular-files.js';
import { readFormatContextSource } from './format-context-source.js';
import { isTweeFile, TWEE_SOURCE_GLOB, usesTwee2, type CompilerProject, type CompilerSources } from './compiler-project.js';

export { isTweeFile };
export { canDiscoverProjectPath, findProjectRoot, isExcludedProjectFile, isWithin };

export const projectGlobOptions = { magicalBraces: true, windowsPathsNoEscape: sep === '\\' };

export function isTweeLanguage(languageId: string | undefined): boolean {
  return languageId === 'twee' || languageId === 'twee3' || languageId === 'spindle';
}

/**
 * JavaScript/TypeScript files scanned for `Story.defineMacro({...})` calls.
 */
const MACRO_SOURCE_PATTERN = /\.[cm]?[jt]s$/i;

/** Glob matching {@link MACRO_SOURCE_PATTERN}. */
export const MACRO_SOURCE_GLOB = '**/*.{[jJtT][sS],[cCmM][jJtT][sS]}';

/** Whether a URI or path names a JS/TS macro source file. */
export function isMacroSource(uriOrPath: string): boolean {
  if (/^file:/i.test(uriOrPath) && /[%?#]/.test(uriOrPath)) {
    try {
      return MACRO_SOURCE_PATTERN.test(fileURLToPath(uriOrPath));
    } catch {
      return false;
    }
  }
  return MACRO_SOURCE_PATTERN.test(uriOrPath);
}

/**
 * Find the JS/TS macro source files under `root` (absolute paths),
 * skipping those matched by {@link isExcludedProjectFile}.
 */
export function findMacroSourceFiles(root: string): Promise<string[]> {
  return findProjectFiles(root, MACRO_SOURCE_GLOB);
}

/** Discover all story and macro sources under the same project root. */
export async function findProjectSources(root: string, compilerPaths?: CompilerSources): Promise<string[]> {
  if (compilerPaths) return [...compilerPaths.keys()];
  const [stories, macros] = await Promise.all([
    findProjectFiles(root, TWEE_SOURCE_GLOB),
    findMacroSourceFiles(root),
  ]);
  return [...stories, ...macros];
}

/**
 * Find the files matching `pattern` under `root` (absolute paths), skipping
 * symbolic links, hidden entries, dependencies and build output like
 * {@link findMacroSourceFiles}.
 */
export async function findProjectFiles(root: string, pattern: string): Promise<string[]> {
  const excluded = (p: Path): boolean => isExcludedProjectFile(p.fullpath(), root)
    || !canDiscoverProjectPath(p.fullpath(), root);
  const files = await glob(pattern, {
    ...projectGlobOptions,
    cwd: root,
    absolute: true,
    nodir: true,
    follow: false,
    // Hidden entries are excluded by the predicate, not by glob's default
    dot: true,
    ignore: { ignored: excluded, childrenIgnored: excluded },
    // Glob can read a literal prefix before consulting childrenIgnored.
    fs: {
      readdir(path, options, callback) {
        if (canDiscoverProjectPath(path, root)) readdir(path, options, callback);
        else callback(null, []);
      },
    },
  });
  // Recheck after enumeration: files or their ancestors may have disappeared
  // or become links while glob was running.
  return files.filter(file => canDiscoverProjectPath(file, root) && isRegularFile(file)).sort(compareSourcePaths);
}

/** The deepest directory containing all of the given (absolute) files. */
export function commonDirectory(files: string[]): string {
  return files.map(f => dirname(f)).reduce((a, b) => {
    while (!isWithin(b, a) && dirname(a) !== a) a = dirname(a);
    return a;
  });
}

/**
 * Add the selected project's sources without replacing explicitly supplied
 * contents or loading sources from independently marked nested projects.
 */
export async function addProjectSources(
  contents: Map<string, string>,
  root: string,
  compilerProject?: CompilerProject,
  checkCompilerEncodings = false,
): Promise<void> {
  const compilerPaths = compilerProject?.sources;
  for (const filePath of await findProjectSources(root, compilerPaths)) {
    if (filePath === compilerProject?.output) continue;
    if (!compilerPaths?.has(filePath) && findProjectRoot(dirname(filePath), root) !== root) continue;
    const uri = pathToFileURL(filePath).toString();
    if (contents.has(uri)) continue;
    if ((compilerPaths?.get(filePath) ?? (isTweeFile(filePath) ? 'story' : 'script')) === 'story') {
      const twee2 = usesTwee2(compilerProject?.sourcePaths?.get(filePath) ?? filePath, compilerProject);
      const encoding = compilerPaths?.has(filePath) ? (checkCompilerEncodings ? 'compiler-twee' : 'utf16-bom') : 'utf8';
      const text = readFormatContextSource(filePath, twee2, encoding);
      if (text !== undefined) contents.set(uri, text);
      continue;
    }
    try {
      contents.set(uri, readRegularFile(filePath, undefined, compilerPaths?.get(filePath) === 'script' ? 'utf16-bom' : 'utf8'));
    } catch {
      // Skip unreadable files
    }
  }
}
