import * as os from 'node:os';
import * as path from 'node:path';

/** Expands a leading `~` to the current user's home directory. */
export function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}
