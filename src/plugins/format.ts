import { splitLines } from '../core/text.js';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { FormattingOptions, TextEdit } from 'vscode-languageserver';
import type { Range } from '../core/types.js';
import { requestedDocumentUri, type SpindlePlugin, type PluginContext } from '../core/plugin/plugin-api.js';
import { formatPassage } from '@rohal12/spindle/tooling';
import { WorkspaceModel } from '../core/workspace/workspace-model.js';
import { createBatchWorkspace } from '../core/workspace/batch-workspace.js';
import { isLegacyFormattingPath, resolvePassageTags, type TagAliases } from '../core/workspace/compiler-project.js';
import { readFileContents, type BatchProject } from '../core/workspace/file-inputs.js';
import { readRegularFile } from '../core/workspace/regular-files.js';
import type { StoryFormat } from '../core/workspace/story-format.js';
import type { SpindleTarget } from '../core/workspace/spindle-version.js';
import { macroTokens } from '../core/markup/tokens.js';
import { createsPassageBoundary, isMarkupPassage, isRuntimePassage, parsePassageHeader } from '../core/parsing/passage-parser.js';
import { splitPassages, classifyPassage } from './format/segment.js';
import { loadPrettier, type IndentationOptions } from './format/prettier-bridge.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FormatOptions {
  /** Document path or file URI used to resolve its Prettier configuration. */
  filePath?: string;
  /** Compiler aliases that determine script, stylesheet and other passage roles. */
  tagAliases?: TagAliases;
  /** Returns true if the named macro is a block/container macro. */
  isBlock?: (name: string) => boolean;
  /** Returns true for sub-macros that dedent to parent level (else, elseif, next, case, default). */
  isDedentingSubMacro?: (name: string) => boolean;
  /** If set, wrap prose lines exceeding this character count. */
  maxLineLength?: number;
  /** Editor indentation defaults, overridden by project Prettier settings. */
  indentation?: IndentationOptions;
}

export const LEGACY_FORMAT_NOTE = 'Skipped Twee 2 sources to preserve their passage headers.';

/** Keep legacy sources in the project snapshot while limiting writes to modern UTF-8 files. */
export async function readFormattingBatch(selected: ReadonlyMap<string, string>, project: BatchProject, cwd: string) {
  const candidates: string[] = [];
  const legacyFiles: string[] = [];
  for (const [file, path] of selected) {
    const legacy = isLegacyFormattingPath(file, path, project.compilerProject);
    (legacy ? legacyFiles : candidates).push(file);
  }
  const texts = readFileContents(candidates);
  const contents = new Map([...texts].map(([file, text]) => [pathToFileURL(file).href, text]));
  for (const file of legacyFiles) contents.set(pathToFileURL(file).href, readRegularFile(file, undefined, 'compiler'));
  const context = await buildProjectFormatContext([...selected.keys()], contents, cwd, { selectedPaths: selected, project });
  return { texts, context, skippedLegacy: legacyFiles.length > 0 };
}

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------

/** Default dedenting sub-macros. */
const DEFAULT_DEDENTING = new Set(['else', 'elseif', 'next', 'case', 'default']);

// ---------------------------------------------------------------------------
// Default block detection from the built-in macros + document scan
// ---------------------------------------------------------------------------

/** Use the same passage roles and effective metadata as the LSP. */
function buildDefaultIsBlock(text: string, tagAliases?: TagAliases): (name: string) => boolean {
  const workspace = new WorkspaceModel({ tagAliases });
  const uri = 'file:///format.twee';
  try {
    workspace.initialize(new Map([[uri, text]]));
    return snapshotIsBlock(workspace);
  } finally {
    workspace.dispose();
  }
}

/** Resolve the format gate, target and roles from one snapshot before any writes. */
export async function buildProjectFormatContext(
  files: string[],
  contents: Map<string, string>,
  cwd = process.cwd(),
  options?: { project: BatchProject; selectedPaths: ReadonlyMap<string, string> },
): Promise<{ format: StoryFormat; target: SpindleTarget; isBlock: (name: string) => boolean; tagAliases?: TagAliases }> {
  // The selector limits writes, while sibling stories still define effective roles.
  const workspace = await createBatchWorkspace(files, contents, undefined, cwd, options);
  try {
    return {
      format: { name: workspace.storyFormat, isSpindle: workspace.isSpindleProject() },
      target: workspace.target,
      isBlock: snapshotIsBlock(workspace),
      tagAliases: workspace.tagAliases,
    };
  } finally {
    workspace.dispose();
  }
}

function snapshotIsBlock(workspace: WorkspaceModel): (name: string) => boolean {
  const known = new Map(
    [...workspace.macros.getAllMacros(), ...workspace.widgets.getAllWidgets()]
      .map(macro => [macro.name.toLowerCase(), workspace.isContainer(macro.name)]),
  );
  const inferred = new Set<string>();
  for (const uri of workspace.documents.getUris()) {
    if (workspace.isDraft(uri)) continue;
    for (const passage of workspace.markup.get(uri)?.passages ?? []) {
      for (const token of macroTokens(passage)) {
        if (token.isClose) inferred.add(token.name.toLowerCase());
      }
    }
  }
  // Retain unknown custom-container formatting without overriding a known role.
  return name => known.get(name.toLowerCase()) ?? inferred.has(name.toLowerCase());
}

// ---------------------------------------------------------------------------
// Core format functions
// ---------------------------------------------------------------------------

/**
 * Format an entire document: each passage body with Spindle's
 * `formatPassage` (block macro indentation, trailing whitespace, Prettier for
 * script and stylesheet passages, `<script>` and HTML blocks), and the Twee
 * layer around them here.
 *
 * Rules of this layer:
 *  1. Normalize passage headers: `::  Name  [tag]` -> `:: Name [tag]`
 *  2. Keep one blank line between passages that were separated by blank lines
 *  3. Ensure file ends with a single newline, in the document's line-ending style
 */
export async function formatDocument(text: string, options?: FormatOptions): Promise<string> {
  // Byte order marks are not story text. Preserve the whole prefix without recursion.
  const start = bomLength(text);
  const prefix = text.slice(0, start);
  text = text.slice(start);
  // Format with LF endings, then give the output the document's own style
  const eol = dominantEol(text);
  const output = await formatLf(splitLines(text).join('\n'), options);
  return prefix + output.replace(/\n/g, eol);
}

function bomLength(text: string): number {
  let start = 0;
  while (text.charCodeAt(start) === 0xfeff) start++;
  return start;
}

/**
 * The most common document line ending (LF, CRLF or CR), preferring the
 * first encountered on a tie. The compiler normalizes each form to LF.
 */
function dominantEol(text: string): string {
  const counts = new Map<string, number>();
  for (const [ending] of text.matchAll(/\r\n|[\r\n]/g)) {
    counts.set(ending, (counts.get(ending) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '\n';
}

function passageFormatKind(header: string, line: number, aliases?: TagAliases) {
  const role = parsePassageHeader(header, line);
  if (role) role.tags = resolvePassageTags(role.tags, aliases);
  const kind = classifyPassage(header, role?.tags);
  return role && (role.name === 'StorySettings' || !isRuntimePassage({ name: role.name })
    || role.tags.includes('Twine.private') || (kind === 'normal' && !isMarkupPassage(role))) ? undefined : kind;
}

/** Candidate header lines inside a body can be malformed and still need to stay as authored. */
function headerLines(body: string): string[] {
  return splitLines(body).filter(line => /^\uFEFF*::/.test(line));
}

function formattingRolesAgree(text: string, first?: TagAliases, second?: TagAliases): boolean {
  return first === second || splitPassages(text.slice(bomLength(text))).every(({ header, startLine }) =>
    passageFormatKind(header, startLine, first) === passageFormatKind(header, startLine, second));
}

async function formatLf(text: string, options?: FormatOptions): Promise<string> {
  const isBlock = options?.isBlock ?? buildDefaultIsBlock(text, options?.tagAliases);
  const isDedentingSubMacro = options?.isDedentingSubMacro
    ?? ((name: string) => DEFAULT_DEDENTING.has(name.toLowerCase()));
  const prettier = await loadPrettier(options?.filePath, options?.indentation);
  const indentation = prettier?.options ?? options?.indentation;

  const passages = splitPassages(text);
  const resultLines: string[] = [];

  for (let pi = 0; pi < passages.length; pi++) {
    const passage = passages[pi];

    // Preserve blank line separator between passages when the original had one
    if (pi > 0 && passage.header) {
      const prev = passages[pi - 1];
      const prevBodyLineCount = prev.body ? prev.body.split('\n').length - 1 : 0;
      const prevEndLine = prev.startLine + (prev.header ? 1 : 0) + prevBodyLineCount;
      if (passage.startLine > prevEndLine) {
        // There were blank lines between passages — emit one blank separator
        resultLines.push('');
      }
    }

    // Normalize and emit passage header
    if (passage.header) {
      resultLines.push(normalizePassageHeader(passage.header));
    }

    if (passage.body === '') continue;
    // Compiler metadata, including the legacy IFID, keeps its name-based role even with code tags.
    const kind = passageFormatKind(passage.header, passage.startLine, options?.tagAliases);
    const body = kind === undefined ? passage.body
      : await formatPassage(passage.body, {
      kind,
      prettier: prettier?.prettier,
      prettierOptions: prettier?.options,
      isBlock,
      isDedentingSubMacro,
      maxLineLength: options?.maxLineLength,
      indent: indentation?.useTabs ? 'tab' : indentation?.tabWidth,
    });
    // Formatters for embedded languages can trim FEFF as whitespace. Twee keeps it as content.
    const lostFeff = passage.body.includes('\uFEFF') && body.split('\uFEFF').length < passage.body.split('\uFEFF').length;
    // Preserve malformed headers in the body and reject newly introduced headers.
    const unsafeBoundary = body !== passage.body && (createsPassageBoundary(passage.body, body)
      || !isDeepStrictEqual(headerLines(passage.body), headerLines(body)));
    const safeBody = lostFeff || unsafeBoundary ? passage.body : body;
    resultLines.push(safeBody.replace(/\n$/, ''));
  }

  return resultLines.join('\n').replace(/\n*$/, '\n');
}

/** Format with complete passage context and apply only edits inside the selection. */
export async function formatRange(text: string, range: Range, options?: FormatOptions): Promise<string> {
  const doc = TextDocument.create('', 'twee', 0, text);
  return TextDocument.applyEdits(doc, await rangeEdits(doc, range, options));
}

async function rangeEdits(doc: TextDocument, range: Range, options?: FormatOptions): Promise<TextEdit[]> {
  const start = doc.offsetAt(range.start);
  const end = doc.offsetAt(range.end);
  if (start >= end) return [];

  const text = doc.getText();
  if (start === 0 && end === text.length) return documentEdits(doc, options);

  const prefixLength = bomLength(text);
  const opts = { ...options, isBlock: options?.isBlock ?? buildDefaultIsBlock(text, options?.tagAliases) };
  const edits: TextEdit[] = [];
  function addEdit(from: number, original: string, result: string, allowEndInsertion = false): void {
    if (result === original) return;
    let left = 0;
    while (left < original.length && original[left] === result[left]) left++;
    let right = 0;
    while (right < Math.min(original.length, result.length) - left
      && original.at(-1 - right) === result.at(-1 - right)) right++;
    const editStart = from + left;
    const editEnd = from + original.length - right;
    const editRange = { start: doc.positionAt(editStart), end: doc.positionAt(editEnd) };
    if (editStart < start || editEnd > end || (editStart === end && !allowEndInsertion)
      || doc.offsetAt(editRange.start) !== editStart
      || doc.offsetAt(editRange.end) !== editEnd) return;
    edits.push({ range: editRange, newText: result.slice(left, result.length - right) });
  }

  function addBodyEdits(line: number, from: number, original: string, result: string): void {
    const before = splitLines(original);
    const after = splitLines(result);
    // The document formatter adds a terminator even when the last line had none.
    if (before.at(-1) !== '' && after.at(-1) === '') after.pop();
    if (before.length !== after.length || before.some((text, i) => text.trim() !== after[i].trim())) {
      // Reflow and code changes can span lines and must stay together.
      addEdit(from, original, result);
      return;
    }
    // Line-local whitespace edits can use the full passage's indentation
    // while leaving other lines and their original terminators untouched.
    for (let i = 0; i < before.length; i++) {
      const offset = doc.offsetAt({ line: line + i, character: 0 });
      const original = before[i];
      const result = after[i];
      const content = original.trim();
      if (!content) {
        addEdit(offset, original, result);
        continue;
      }
      const originalStart = original.indexOf(content);
      const resultStart = result.indexOf(content);
      const originalEnd = originalStart + content.length;
      // An insertion at the end of selected indentation still belongs to it.
      addEdit(offset, original.slice(0, originalStart), result.slice(0, resultStart), originalStart > 0 && offset < end);
      addEdit(offset + originalEnd, original.slice(originalEnd), result.slice(resultStart + content.length));
    }
  }

  for (const passage of splitPassages(text)) {
    const from = doc.offsetAt({ line: passage.startLine, character: 0 });
    const lineCount = (passage.header ? 1 : 0) + (passage.body ? splitLines(passage.body).length - 1 : 0);
    const bodyEnd = passage.startLine + lineCount;
    const to = doc.offsetAt({ line: bodyEnd, character: 0 });
    // The segmenter trims separator lines from the body. Edit their whitespace
    // independently so a selection can exclude the adjacent passages.
    for (let line = Math.max(bodyEnd, range.start.line); line < passage.endLine && line <= range.end.line; line++) {
      const offset = Math.max(prefixLength, doc.offsetAt({ line, character: 0 }));
      const lineEnd = doc.offsetAt({ line, character: Infinity });
      addEdit(offset, text.slice(offset, lineEnd), '');
    }
    if (from >= end || to <= start) continue;

    const original = text.slice(from, to);
    const result = await formatDocument(original, opts);
    if (passage.header) {
      const formattedHeader = /^[^\r\n]*(?:\r\n|[\r\n])/.exec(result)?.[0] ?? '';
      addEdit(from, passage.header, splitLines(formattedHeader)[0]);
      if (passage.body) {
        const bodyLine = passage.startLine + 1;
        const bodyStart = doc.offsetAt({ line: bodyLine, character: 0 });
        addBodyEdits(bodyLine, bodyStart, text.slice(bodyStart, to), result.slice(formattedHeader.length));
      }
    } else {
      addBodyEdits(passage.startLine, from, original, result);
    }
  }
  return edits;
}

async function documentEdits(doc: TextDocument, options?: FormatOptions): Promise<TextEdit[]> {
  const text = doc.getText();
  const formatted = await formatDocument(text, options);
  if (formatted === text) return [];
  return [{
    range: { start: { line: 0, character: 0 }, end: doc.positionAt(text.length) },
    newText: formatted,
  }];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizePassageHeader(line: string): string {
  const header = parsePassageHeader(line, 0);
  if (!header) return line;
  const { start, end } = header.nameRange;
  const name = line.slice(start.character, end.character);
  const suffix = line.slice(end.character).trim();
  return `:: ${name}${suffix ? ` ${suffix}` : ''}`;
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

export const formatPlugin: SpindlePlugin = {
  id: 'format',
  capabilities: {
    documentFormattingProvider: true,
    documentRangeFormattingProvider: true,
  },
  initialize(ctx: PluginContext) {
    function formatEdits({ textDocument: { uri, [requestedDocumentUri]: requestedUri = uri }, range, options: formatting }: {
      textDocument: { uri: string; [requestedDocumentUri]?: string };
      range?: Range;
      options?: FormattingOptions;
    }): Promise<TextEdit[] | null> | TextEdit[] {
      const languageId = ctx.documentLanguageId?.(uri);
      const text = ctx.workspace.documents.getText(uri);
      if (text === undefined) return [];
      return ctx.workspace.withDocumentScope(uri, async workspace => {
        if (!workspace.isSpindleProject()) return null;
        if (!workspace.isStoryDocument(uri, languageId) || workspace.isLegacyFormatSource(uri)) return [];
        const doc = TextDocument.create(uri, 'twee', 0, text);
        const isBlock = snapshotIsBlock(workspace);
        const usedRoles = new Map<string, boolean>();
        const options: FormatOptions = {
          isDedentingSubMacro: name => DEFAULT_DEDENTING.has(name.toLowerCase()),
          filePath: workspace.formattingPath(requestedUri),
          tagAliases: workspace.tagAliases,
          indentation: formatting && { tabWidth: formatting.tabSize, useTabs: !formatting.insertSpaces },
        };
        const format = (isBlock: NonNullable<FormatOptions['isBlock']>) => range
          ? rangeEdits(doc, range, { ...options, isBlock }) : documentEdits(doc, { ...options, isBlock });
        const edits = await format(name => {
          const role = isBlock(name);
          usedRoles.set(name, role);
          return role;
        });
        if (await ctx.hasFormattingConflict?.(uri, text, async peer => {
          if (!formattingRolesAgree(text, options.tagAliases, peer.tagAliases)) return false;
          const peerIsBlock = snapshotIsBlock(peer);
          for (const [name, role] of usedRoles) {
            if (peerIsBlock(name) !== role) return isDeepStrictEqual(edits, await format(peerIsBlock));
          }
          return true;
        })) return null;
        return edits;
      });
    }

    ctx.connection.onDocumentFormatting(formatEdits);
    ctx.connection.onDocumentRangeFormatting(formatEdits);
  },
};
