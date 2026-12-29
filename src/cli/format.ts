import { writeFormattedFile } from '../core/workspace/regular-files.js';
import { parseArgs as parseNodeArgs } from 'node:util';
import { resolveInputTargets, relativeTo } from '../core/workspace/file-inputs.js';
import { formattingSourcePath } from '../core/workspace/compiler-project.js';

import { readFormattingBatch, formatDocument, LEGACY_FORMAT_NOTE } from '../plugins/format.js';
import { skippedFormatNote } from '../core/workspace/story-format.js';
import { unsupportedVersionMessage } from '../core/workspace/spindle-version.js';
import { escapeTerminalText } from './terminal-text.js';
import { positiveLineLength } from './arguments.js';

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface FormatOptions {
  check: boolean;
  maxLineLength: number | null;
  patterns: string[];
}

function parseArgs(args: string[]): FormatOptions {
  const { values, positionals, tokens } = parseNodeArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: { check: { type: 'boolean', default: false }, 'max-line-length': { type: 'string' } },
  });
  let maxLineLength = null;
  for (const token of tokens) {
    if (token.kind === 'option' && token.name === 'max-line-length') maxLineLength = positiveLineLength(token.value);
  }
  return {
    check: values.check,
    maxLineLength,
    patterns: positionals,
  };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

export async function runFormat(args: string[]): Promise<number> {
  try {
    return await formatBatch(args);
  } catch (error) {
    console.error(escapeTerminalText(`spindle-lsp format: ${error instanceof Error ? error.message : String(error)}`));
    return 2;
  }
}

async function formatBatch(args: string[]): Promise<number> {
  const options = parseArgs(args);
  const cwd = process.cwd();

  const { selected, project } = await resolveInputTargets(options.patterns, cwd, true);
  if (selected.size === 0) {
    console.log('No files found');
    return 0;
  }

  const { texts, context: { format: storyFormat, target, isBlock, tagAliases }, skippedLegacy } = await readFormattingBatch(selected, project, cwd);
  // The project's effective StoryData authorizes formatting, even for a subset.
  if (!storyFormat.isSpindle) {
    console.error(escapeTerminalText(skippedFormatNote(storyFormat)));
    return 0;
  }

  // Spindle reads the markup by the rules of its release: say so when the
  // project's is older than the one this formatter follows
  if (!target.supported) console.error(escapeTerminalText(`Warning: ${unsupportedVersionMessage(target)}`));
  if (skippedLegacy) console.error(LEGACY_FORMAT_NOTE);

  const formatOpts = { isBlock, tagAliases, maxLineLength: options.maxLineLength ?? undefined };

  const unformatted: string[] = [];
  let failed = false;

  for (const [filePath, text] of texts) {
    const selectedPath = selected.get(filePath)!;
    try {
      const formatted = await formatDocument(text, {
        ...formatOpts, filePath: formattingSourcePath(filePath, selectedPath, project.compilerProject),
      });

      if (formatted !== text) {
        if (options.check) {
          unformatted.push(relativeTo(cwd, selectedPath));
        } else {
          writeFormattedFile(filePath, text, formatted);
        }
      }
    } catch (error) {
      failed = true;
      console.error(escapeTerminalText(`spindle-lsp format: ${filePath}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }

  if (failed) return 2;

  if (options.check) {
    if (unformatted.length > 0) {
      for (const file of unformatted) {
        console.log(escapeTerminalText(file));
      }
      console.log(`\n${unformatted.length} file${unformatted.length !== 1 ? 's' : ''} would be reformatted`);
      return 1;
    }
    return 0;
  }

  return 0;
}
