import type { Range, WidgetDef } from '../core/types.js';
import { splitLines } from '../core/text.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { documentMacroHeads } from '../core/markup/macro-heads.js';
import { documentPassageRefs, importedPassageRefs } from '../core/markup/passage-refs.js';

// ---------------------------------------------------------------------------
// Core code lens function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface CodeLensItem {
  range: Range;
  command: {
    title: string;
  };
}

/**
 * Compute code lenses for a document.
 *
 * Shows:
 *  - Above passage headers: "N references"
 *  - Above widget definitions: "N usages"
 *  - Above StoryVariables declarations: "N usages"
 */
export function computeCodeLenses(uri: string, workspace: WorkspaceModel): CodeLensItem[] {
  const text = workspace.documents.getText(uri);
  if (text === undefined) return [];

  // Lines end at `\n`; a CRLF document's `\r` is part of the line break, not of the line
  const lines = splitLines(text);
  const lenses: CodeLensItem[] = [];
  const addLens = (line: number, title: string, range?: Range): void => {
    lenses.push({
      range: range ?? {
        start: { line, character: 0 },
        end: { line, character: lines[line].length },
      },
      command: { title },
    });
  };

  const variableLines = new Map<number, string>();
  for (const declaration of workspace.variables.getAllDeclarations('$')) {
    if (declaration.declarationUri === uri && declaration.declarationRange) {
      variableLines.set(declaration.declarationRange.start.line, declaration.name);
    }
  }
  const variableCounts = variableLines.size > 0 ? workspace.variables.getUsageCounts() : new Map<string, number>();
  const widgets = workspace.widgets.getAllWidgets().filter(widget => widget.uri === uri);
  const widgetsByLine = new Map<number, WidgetDef[]>();
  for (const widget of widgets) {
    const line = widget.range.start.line;
    const sameLine = widgetsByLine.get(line);
    if (sameLine) sameLine.push(widget);
    else widgetsByLine.set(line, [widget]);
  }
  const headers = new Map(workspace.passages.getPassagesInDocument(uri)
    .map(passage => [passage.headerEnd.start.line, passage]));
  const counts = projectCounts(workspace);
  const passageCounts = headers.size ? counts.passages() : undefined;
  const widgetCounts = widgets.length ? counts.widgets() : undefined;
  for (let lineNum = 0; lineNum < lines.length; lineNum++) {

    // --- Passage headers ---
    const header = headers.get(lineNum);
    if (header) {
      const passageName = header.name;
      if (passageName === 'StoryData') continue;

      // references only: a name declared twice is two declarations, not references
      const refCount = passageCounts?.get(passageName) ?? 0;

      addLens(lineNum, `${refCount} reference${refCount !== 1 ? 's' : ''}`, header.headerEnd);
      continue;
    }

    // --- Widget definitions ---
    const sameLine = widgetsByLine.get(lineNum) ?? [];
    for (const widget of sameLine) {
      const key = widget.name.toLowerCase();
      const usageCount = workspace.getEffectiveMacro(key) ? 0
        : (widgetCounts?.get(key) ?? 0) + workspace.widgets.importedUsageCount(key);
      const title = `${usageCount} usage${usageCount !== 1 ? 's' : ''}`;
      if (sameLine.length > 1) addLens(lineNum, `${widget.name}: ${title}`, {
        start: widget.range.start,
        end: { line: lineNum, character: lines[lineNum].length },
      });
      else addLens(lineNum, title);
    }

    // --- StoryVariables declarations ---
    const varName = variableLines.get(lineNum);
    if (varName !== undefined) {
      const usageCount = variableCounts.get(varName) ?? 0;

      addLens(lineNum, `${usageCount} usage${usageCount !== 1 ? 's' : ''}`);
    }
  }

  return lenses;
}

const projectCountCache = new WeakMap<WorkspaceModel, ReturnType<typeof createProjectCounts>>();

function projectCounts(workspace: WorkspaceModel) {
  const generation = workspace.markup.generation;
  let counts = projectCountCache.get(workspace);
  if (counts?.generation !== generation) {
    counts = createProjectCounts(workspace, generation);
    projectCountCache.set(workspace, counts);
  }
  return counts;
}

function createProjectCounts(workspace: WorkspaceModel, generation: number) {
  let passageCounts: Map<string, number> | undefined;
  let widgetCounts: Map<string, number> | undefined;
  const increment = (counts: Map<string, number>, name: string, amount = 1) =>
    counts.set(name, (counts.get(name) ?? 0) + amount);
  return {
    generation,
    passages() {
      if (passageCounts) return passageCounts;
      const counts = new Map<string, number>();
      for (const uri of workspace.documents.getUris()) {
        const doc = workspace.markup.get(uri);
        if (doc) for (const { name } of documentPassageRefs(doc)) increment(counts, name);
      }
      for (const { name } of importedPassageRefs(workspace)) increment(counts, name);
      return passageCounts = counts;
    },
    widgets() {
      if (widgetCounts) return widgetCounts;
      const counts = new Map<string, number>();
      const effective = new Set(workspace.getEffectiveAuthoredPassages());
      const countBracketLinks = workspace.widgets.getWidget('link') !== undefined && !workspace.getEffectiveMacro('link');
      for (const uri of workspace.documents.getUris()) {
        const doc = workspace.markup.get(uri);
        if (!doc) continue;
        for (const head of documentMacroHeads(doc)) {
          if (head.invocation && !head.closing && effective.has(head.passage.passage)) {
            increment(counts, head.name.toLowerCase());
          }
        }
        if (countBracketLinks) {
          for (const passage of doc.passages) {
            if (effective.has(passage.passage)) increment(counts, 'link', passage.bracketLinks.length);
          }
        }
      }
      return widgetCounts = counts;
    },
  };
}

// ---------------------------------------------------------------------------
// Plugin wrapper (LSP integration)
// ---------------------------------------------------------------------------

function toLspRange(r: Range): import('vscode-languageserver').Range {
  return {
    start: { line: r.start.line, character: r.start.character },
    end: { line: r.end.line, character: r.end.character },
  };
}

export const codeLensPlugin: SpindlePlugin = {
  id: 'code-lens',
  capabilities: {
    codeLensProvider: {
      resolveProvider: false,
    },
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onCodeLens((params) => {
      const lenses = computeCodeLenses(params.textDocument.uri, ctx.workspace);
      return lenses.map(l => ({
        range: toLspRange(l.range),
        command: {
          title: l.command.title,
          // Informational counts: no editor-specific navigation command is registered.
          command: '',
        },
      }));
    });
  },
};
