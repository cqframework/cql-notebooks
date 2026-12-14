import * as vscode from 'vscode';
import { CellStatusStore } from './cellStatusStore';
import { NOTEBOOK_TYPE } from './cqlNotebookSerializer';
import { cellStatusText } from './statusText';

/**
 * Registers a left-aligned status-bar item that shows the last-run define values for each cell.
 * The controller owns `store` and updates it after execution.
 */
export function registerCellStatusBarProvider(store: CellStatusStore): vscode.Disposable {
  const provider = createCellStatusBarProvider(store);
  return vscode.Disposable.from(
    vscode.notebooks.registerNotebookCellStatusBarItemProvider(NOTEBOOK_TYPE, provider),
    provider,
  );
}

/** Builds a provider that reads from `store` and refreshes when the store changes. */
export function createCellStatusBarProvider(store: CellStatusStore): CellStatusBarProvider {
  return new CellStatusBarProvider(store);
}

export class CellStatusBarProvider
  implements vscode.NotebookCellStatusBarItemProvider, vscode.Disposable
{
  private readonly didChange = new vscode.EventEmitter<void>();
  private readonly subscription: { dispose(): void };

  readonly onDidChangeCellStatusBarItems = this.didChange.event;

  constructor(private readonly store: CellStatusStore) {
    this.subscription = store.onChange(() => this.didChange.fire());
  }

  provideCellStatusBarItems(cell: vscode.NotebookCell): vscode.NotebookCellStatusBarItem[] {
    const status = this.store.get(cell.notebook.uri.toString(), cell.index);
    if (!status) {
      return [];
    }

    const rendered = cellStatusText(status);
    if (!rendered) {
      return [];
    }

    const item = new vscode.NotebookCellStatusBarItem(
      rendered.text,
      vscode.NotebookCellStatusBarAlignment.Left,
    );
    item.priority = 1;
    item.tooltip = rendered.tooltip;
    return [item];
  }

  dispose(): void {
    this.subscription.dispose();
    this.didChange.dispose();
  }
}
