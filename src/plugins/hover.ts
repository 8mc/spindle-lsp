import { MarkupKind, type Hover } from 'vscode-languageserver';
import type { Position, Range } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import type { PassageMarkup } from '../core/markup/passage-markup.js';
import { positionToOffset } from '../core/text.js';
import { macroTokens } from '../core/markup/tokens.js';
import { macroHeadAt } from '../core/markup/macro-heads.js';
import { variableUses, type VariableUse } from './markup-symbols.js';

// ---------------------------------------------------------------------------
// Core hover function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface HoverResult {
  contents: string;
  range: Range;
}

/**
 * Compute hover information for the symbol at the given position.
 *
 * Provides information for:
 *  - Macro names -> description, parameters, block/inline
 *  - Variables -> "Story variable" / "Temp variable" / "Local variable" + type info
 *  - Widget names -> widget info with params
 *
 * The symbols are those Spindle's tooling API reads in the passage's markup
 * (see markup-symbols.ts), the same ones the semantic tokens highlight:
 * macros and variables in a label or an HTML attribute value count, text in
 * a comment, a string or prose does not.
 */
export function getHoverInfo(
  uri: string,
  position: Position,
  workspace: WorkspaceModel,
  kind: MarkupKind = MarkupKind.Markdown,
): HoverResult | null {
  const doc = workspace.markup.get(uri);
  if (!doc) return null;
  const passage = doc.passageAt(position);
  if (!passage) return null;
  const offset = positionToOffset(position, doc.lineStarts);
  if (offset < passage.bodyStart) return null;
  const at = passage.contentOffset(offset);

  const markdown = kind === MarkupKind.Markdown;
  return getMacroHover(passage, at, workspace, markdown) ?? getVariableHover(passage, at, workspace, markdown);
}

// ---------------------------------------------------------------------------
// Sub-functions
// ---------------------------------------------------------------------------

function inlineCode(text: string, markdown: boolean): string {
  return markdown ? `\`${text}\`` : text;
}

/** Unwrap the fenced examples and inline code used in macro descriptions. */
function plainDescription(text: string): string {
  const lines: string[] = [];
  let inExample = false;
  for (const line of text.split(/\r?\n/)) {
    if (line === '```') {
      inExample = !inExample;
    } else {
      lines.push(inExample ? line : line.replace(/`([^`]+)`/g, '$1'));
    }
  }
  return lines.join('\n');
}

function getMacroHover(passage: PassageMarkup, at: number, workspace: WorkspaceModel, markdown: boolean): HoverResult | null {
  for (const macro of macroTokens(passage)) {
    if (at < macro.nameStart || at > macro.nameEnd) continue;
    const range = passage.range(macro.nameStart, macro.nameEnd);

    const info = workspace.getEffectiveMacro(macro.name);
    if (info) {
      const role = `(${info.block ? 'container' : 'inline'} macro)`;
      const parts = [markdown ? `**${info.name}** _${role}_` : `${info.name} ${role}`];
      if (info.description) {
        parts.push('', markdown ? info.description : plainDescription(info.description));
      }
      if (info.parameters && info.parameters.length > 0) {
        parts.push('', `Parameters: ${inlineCode(info.parameters.join(' '), markdown)}`);
      }
      return { contents: parts.join('\n'), range };
    }

    const widget = workspace.widgets.getWidget(macro.name);
    if (widget && macroHeadAt(passage.doc, passage.position(at))?.invocation) return buildWidgetHover(widget, range, markdown);
  }
  return null;
}

const VARIABLE_KINDS: Record<VariableUse['sigil'], string> = {
  $: 'Story variable',
  _: 'Temp variable',
  '@': 'Local variable',
  '%': 'Transient variable',
};

function getVariableHover(passage: PassageMarkup, at: number, workspace: WorkspaceModel, markdown: boolean): HoverResult | null {
  // A cursor between two adjacent variables (`$a$b`) belongs to the first, as for any token that ends there
  const use = variableUses(passage, workspace).find(candidate => candidate.start <= at && at <= candidate.end);
  if (!use) return null;

  const declared = use.sigil === '$' ? workspace.variables.getDeclared()
    : use.sigil === '%' ? workspace.variables.getDeclaredTransient()
    : undefined;
  const fields = declared?.get(use.name)?.fields;
  const label = VARIABLE_KINDS[use.sigil];
  const name = inlineCode(passage.content.slice(use.start, use.end), markdown);
  const typeInfo = fields?.length ? `\n\nFields: ${fields.map(field => inlineCode(field, markdown)).join(', ')}` : '';
  return {
    contents: `${markdown ? `**${label}**` : label} ${name}${typeInfo}`,
    range: passage.range(use.start, use.end),
  };
}

function buildWidgetHover(widget: import('../core/types.js').WidgetDef, range: Range, markdown: boolean): HoverResult {
  const sig = widget.params.length > 0
    ? widget.params.join(', ')
    : 'no parameters';
  const label = markdown ? '**Widget**' : 'Widget';
  const source = widget.uri ? `Defined in: ${inlineCode(widget.uri, markdown)}` : 'Defined in imported HTML';
  return { contents: `${label} ${inlineCode(widget.name, markdown)}\n\nParameters: ${sig}\n\n${source}`, range };
}

export const hoverPlugin: SpindlePlugin = {
  id: 'hover',
  capabilities: {
    hoverProvider: true,
  },
  initialize(ctx: PluginContext) {
    const kind = ctx.clientCapabilities?.textDocument?.hover?.contentFormat
      ?.find(format => format === MarkupKind.PlainText || format === MarkupKind.Markdown) ?? MarkupKind.Markdown;
    ctx.connection.onHover(({ textDocument: { uri }, position }) => ctx.workspace.withDocumentScope(uri, model => {
      const result = getHoverInfo(uri, position, model, kind);
      return result && {
        contents: { kind, value: result.contents },
        range: result.range,
      } satisfies Hover;
    }));
  },
};
