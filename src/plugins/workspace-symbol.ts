import type { Range } from '../core/types.js';
import type { WorkspaceModel } from '../core/workspace/workspace-model.js';
import type { SpindlePlugin, PluginContext } from '../core/plugin/plugin-api.js';
import { SymbolKind } from 'vscode-languageserver';

// ---------------------------------------------------------------------------
// Core workspace symbol function (no LSP dependency)
// ---------------------------------------------------------------------------

export interface WorkspaceSymbolItem {
  name: string;
  kind: SymbolKind;
  uri: string;
  range: Range;
}

/**
 * Search for symbols across the entire workspace.
 *
 * Returns:
 *  - All passages as Namespace symbols
 *  - All widgets as Function symbols
 *  - All declared story and transient variables as Variable symbols
 *
 * Results are filtered by the query string (case-insensitive substring match).
 */
export function searchWorkspaceSymbols(query: string, workspace: WorkspaceModel): WorkspaceSymbolItem[] {
  const lowerQuery = query.toLowerCase();
  const results: WorkspaceSymbolItem[] = [];

  // Passages
  for (const passage of workspace.passages.getAllPassages()) {
    if (workspace.isDraft(passage.uri)) continue;
    if (lowerQuery && !passage.name.toLowerCase().includes(lowerQuery)) continue;
    results.push({
      name: passage.name,
      kind: SymbolKind.Namespace,
      uri: passage.uri,
      range: passage.range,
    });
  }

  // Widgets
  for (const widget of workspace.widgets.getAllWidgets()) {
    if (!widget.uri) continue;
    if (lowerQuery && !widget.name.toLowerCase().includes(lowerQuery)) continue;
    results.push({
      name: widget.name,
      kind: SymbolKind.Function,
      uri: widget.uri,
      range: widget.range,
    });
  }

  // Declared story and transient variables
  const declarations = [
    ...workspace.variables.getDeclared().values(),
    ...workspace.variables.getDeclaredTransient().values(),
  ];
  for (const decl of declarations) {
    const displayName = decl.sigil + decl.name;
    if (lowerQuery && !displayName.toLowerCase().includes(lowerQuery)) continue;
    if (!decl.declarationUri || !decl.declarationRange) continue;
    results.push({
      name: displayName,
      kind: SymbolKind.Variable,
      uri: decl.declarationUri,
      range: decl.declarationRange,
    });
  }

  return results;
}

export const workspaceSymbolPlugin: SpindlePlugin = {
  id: 'workspace-symbol',
  capabilities: {
    workspaceSymbolProvider: true,
  },
  initialize(ctx: PluginContext) {
    ctx.connection.onWorkspaceSymbol(({ query }) => {
      const { workspace } = ctx;
      let symbols = workspace.isSpindleProject() ? searchWorkspaceSymbols(query, workspace) : undefined;
      for (const uri of workspace.passages.getDocumentUris()) {
        if (!workspace.isDraft(uri) || !workspace.isSpindleDocument(uri)) continue;
        const draft = workspace.withDocumentScope(uri, model => searchWorkspaceSymbols(query, model));
        symbols ??= [];
        for (const symbol of draft) symbols.push(symbol);
      }
      return symbols?.map(({ name, kind, uri, range }) => ({ name, kind, location: { uri, range } })) ?? null;
    });
  },
};
