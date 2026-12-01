import { readFileSync } from 'node:fs';

/** Version of the code running in THIS process. Brokers advertise it in their
 *  probe so peers can tell who runs the newest code (newest wins hosting). */
export const BROKER_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/** Numeric dotted-version compare; missing/invalid versions sort as oldest. */
export function compareVersions(a: string | undefined, b: string | undefined): number {
  const parse = (v: string | undefined) => (v ?? '0.0.0').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}
