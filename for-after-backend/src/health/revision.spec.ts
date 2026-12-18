import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRevision } from './revision.js';

describe('buildRevision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rev-'));
  const file = (text: string) => {
    const p = join(dir, `${Math.random()}`);
    writeFileSync(p, text);
    return p;
  };
  it('reads an archived commit id, shortened', () => {
    expect(buildRevision(file('0123456789abcdef0123456789abcdef01234567\n'))).toBe('0123456789ab');
  });
  it('the checkout placeholder, junk or a missing file: null', () => {
    expect(buildRevision(file('$Format:%H$\n'))).toBeNull();
    expect(buildRevision(file('label typed at deploy'))).toBeNull();
    expect(buildRevision(join(dir, 'missing'))).toBeNull();
  });
});
