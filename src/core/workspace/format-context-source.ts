import { parsePassageHeader } from '../parsing/passage-parser.js';
import { splitLines } from '../text.js';
import { readRegularFile, type TextEncoding } from './regular-files.js';

/** Read a story for the format gate, ignoring malformed UTF-8 only if it has no StoryData. */
export function readFormatContextSource(path: string, twee2Compat = false, encoding?: TextEncoding): string | undefined {
  let mayContainStoryData = true;
  try {
    return readRegularFile(path, bytes => {
      // Twee-ts accepts UTF-16 with a BOM, so these bytes can hide StoryData
      // from the UTF-8 header check even in a modern Twee source.
      const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[0] === 0xfe && bytes[1] === 0xff;
      // Replacement decoding is only used to look for a StoryData header.
      // The rejected source is never indexed or passed to the formatter.
      mayContainStoryData = utf16 || twee2Compat || splitLines(bytes.toString('utf8'))
        .some((line, index) => parsePassageHeader(line, index)?.name === 'StoryData');
    }, encoding);
  } catch (error) {
    if (mayContainStoryData) {
      throw new Error(`Cannot determine the story format: ${path}: ${(error as Error).message}`, { cause: error });
    }
  }
}
