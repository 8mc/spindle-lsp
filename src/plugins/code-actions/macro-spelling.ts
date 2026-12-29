import { pairMarkup, pieceOffset, tokenizeMarkupTolerant, type MacroToken, type MarkupError, type PairedMarkup, type PairingError } from '@rohal12/spindle/tooling';
import type { DocumentMarkup } from '../../core/markup/passage-markup.js';
import { textAt, viewIndex } from '../../core/markup/source-view.js';
import { walkNodes } from '../../core/markup/tree.js';
import { positionToOffset } from '../../core/text.js';
import type { Range } from '../../core/types.js';

function closerFor(pairing: PairedMarkup, opener: number): MacroToken | undefined {
  for (const { token, body } of walkNodes(pairing.nodes)) {
    if (token.start !== opener || token.type !== 'macro') continue;
    const close = body?.close;
    if (close?.type === 'macro' && close.name.toLowerCase() === token.name.toLowerCase()) return close;
    return;
  }
}

function errorOffset(error: MarkupError | PairingError): number {
  return 'start' in error ? error.start : error.offset;
}

/** Validate block spellings within the passage or decoded label containing the tag. */
export class MacroSpellingEdits {
  private remaining = 1_000_000;

  edit(doc: DocumentMarkup | undefined, range: Range, newText: string): { range: Range; newText: string }[] | undefined {
    const edits = [{ range, newText }];
    if (!doc?.context.isBlock(newText)) return edits;
    const passage = doc.passageAt(range.start);
    if (!passage?.isMarkup) return;
    const start = passage.contentOffset(positionToOffset(range.start, doc.lineStarts));
    const end = passage.contentOffset(positionToOffset(range.end, doc.lineStarts));
    const owner = textAt(passage, start, end);
    const source = owner?.text ?? passage.content;
    if (source.length > this.remaining) return;
    this.remaining -= source.length;

    const toLocal = (offset: number) => owner ? viewIndex(owner, offset) : offset;
    const toContent = (offset: number) => owner ? pieceOffset(owner, offset) : offset;
    const { macros, isBlock } = doc.context;
    const tokenize = (text: string) => tokenizeMarkupTolerant(text, { macros, text: owner !== undefined });
    const before = tokenize(source);
    const open = before.tokens.find(token => token.type === 'macro' && !token.isClose
      && token.nameStart === toLocal(start) && token.nameEnd === toLocal(end));
    if (open?.type !== 'macro') return;
    const original = pairMarkup(before.tokens, { macros, isBlock });

    // Ask the pairer to treat the misspelled name as a block so nested tags
    // are accounted for before selecting a corresponding closer to edit.
    const typo = open.name.toLowerCase();
    const pairedTypo = pairMarkup(before.tokens, { macros, isBlock: name => name === typo || isBlock(name) });
    const close = closerFor(pairedTypo, open.start);
    const heads = close ? [open, close] : [open];
    let rewritten = source;
    for (const head of [...heads].reverse()) {
      rewritten = rewritten.slice(0, head.nameStart) + newText + rewritten.slice(head.nameEnd);
    }
    const moved = (offset: number) => heads.reduce((adjusted, head) =>
      adjusted + (offset >= head.nameEnd ? newText.length - (head.nameEnd - head.nameStart) : 0), offset);
    const after = tokenize(rewritten);
    const paired = pairMarkup(after.tokens, { macros, isBlock });
    const repaired = closerFor(paired, open.start);
    if (!repaired) return;
    if (close ? repaired.start !== moved(close.start) : !original.errors.some(error =>
      moved(error.start) === repaired.start && (error.code === 'stray-closer' || error.code === 'mismatched-closer'))) return;

    const existing = new Set([...before.errors, ...original.errors].map(error => `${error.code}:${moved(errorOffset(error))}`));
    if ([...after.errors, ...paired.errors].some(error => !existing.has(`${error.code}:${errorOffset(error)}`))) return;
    if (close) edits.push({ range: passage.range(toContent(close.nameStart), toContent(close.nameEnd)), newText });
    return edits;
  }
}
