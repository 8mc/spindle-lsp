import { TextDocumentSyncKind } from 'vscode-languageserver';
import type { ClientCapabilities, ServerCapabilities } from 'vscode-languageserver';
import type { SpindlePlugin } from '../core/plugin/plugin-api.js';
import { mergeCapabilities } from '../core/plugin/plugin-loader.js';

/**
 * Build the full ServerCapabilities object by combining the base capabilities
 * (text document sync) with all plugin-contributed capabilities.
 */
export function buildCapabilities(
  plugins: SpindlePlugin[],
  client: ClientCapabilities,
): ServerCapabilities {
  const pluginCaps = mergeCapabilities(plugins, client);
  return {
    textDocumentSync: TextDocumentSyncKind.Incremental,
    ...pluginCaps,
  };
}
