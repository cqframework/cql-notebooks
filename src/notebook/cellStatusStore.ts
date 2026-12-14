/**
 * Per-notebook record of the most recent run's define values, used by the cell status bar.
 *
 * `'plain'` means the result came from the CQL Language Server fallback, which does not report
 * `evaluated` / `reused`.
 */

export type DefineValueStatus = 'evaluated' | 'reused' | 'plain';

export interface DefineValue {
  name: string;
  value: string;
  status: DefineValueStatus;
}

export interface CellRunStatus {
  values: DefineValue[];
  success: boolean;
  runAt: number;
}

export interface CellStatusStore {
  set(notebookUri: string, cellIndex: number, status: CellRunStatus): void;
  clear(notebookUri: string, cellIndex?: number): void;
  get(notebookUri: string, cellIndex: number): CellRunStatus | undefined;
  onChange(listener: (notebookUri: string) => void): { dispose(): void };
}

/** Creates an empty store. Callers (the notebook controller) own the instance. */
export function createCellStatusStore(): CellStatusStore {
  const notebooks = new Map<string, Map<number, CellRunStatus>>();
  const listeners = new Set<(notebookUri: string) => void>();

  function notify(notebookUri: string): void {
    for (const listener of [...listeners]) {
      listener(notebookUri);
    }
  }

  return {
    set(notebookUri, cellIndex, status) {
      let cells = notebooks.get(notebookUri);
      if (!cells) {
        cells = new Map();
        notebooks.set(notebookUri, cells);
      }
      cells.set(cellIndex, status);
      notify(notebookUri);
    },

    clear(notebookUri, cellIndex) {
      if (cellIndex === undefined) {
        notebooks.delete(notebookUri);
      } else {
        const cells = notebooks.get(notebookUri);
        if (cells) {
          cells.delete(cellIndex);
          if (cells.size === 0) {
            notebooks.delete(notebookUri);
          }
        }
      }
      notify(notebookUri);
    },

    get(notebookUri, cellIndex) {
      return notebooks.get(notebookUri)?.get(cellIndex);
    },

    onChange(listener) {
      listeners.add(listener);
      return {
        dispose() {
          listeners.delete(listener);
        },
      };
    },
  };
}
