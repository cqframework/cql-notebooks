import { CellRunStatus, DefineValue } from './cellStatusStore';
import { isExpressionDefineName } from './notebookAssembler';

/** Maximum characters of a define value shown in the cell status bar. */
export const STATUS_VALUE_MAX_LENGTH = 40;

/**
 * Formats a cell's last-run define values for the notebook cell status bar.
 *
 * Returns `undefined` when there is nothing to show (no values).
 */
export function cellStatusText(
  status: CellRunStatus,
): { text: string; tooltip: string } | undefined {
  if (status.values.length === 0) {
    return undefined;
  }

  const first = status.values[0];
  const textCore =
    status.values.length === 1 ? formatSingle(first, true) : truncateValue(first.value);
  const tooltip =
    status.values.length === 1
      ? formatSingle(first, false)
      : status.values.map(value => `${value.name} = ${value.value}`).join('\n');

  const badge = statusBadge(status.values);
  return {
    text: badge ? `${textCore}${badge}` : textCore,
    tooltip,
  };
}

function formatSingle(value: DefineValue, truncate: boolean): string {
  const displayed = truncate ? truncateValue(value.value) : value.value;
  if (isExpressionDefineName(value.name)) {
    return displayed;
  }
  return `${value.name} = ${displayed}`;
}

function truncateValue(value: string): string {
  if (value.length <= STATUS_VALUE_MAX_LENGTH) {
    return value;
  }
  return `${value.slice(0, STATUS_VALUE_MAX_LENGTH)}…`;
}

function statusBadge(values: DefineValue[]): string {
  if (values.some(value => value.status === 'reused')) {
    return ' · reused';
  }
  if (values.every(value => value.status === 'evaluated')) {
    return ' · ↻';
  }
  return '';
}
