import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Tailwind 4: `outline-none` (and `outline-hidden`) also set --tw-outline-style to none, and `focus-visible:outline-2`
// only sets the width, reading that style variable. Together they draw no ring on keyboard focus (WCAG 2.4.7). Any
// class string that removes the outline and adds a width on focus must set the style back on focus too.
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) && !e.name.includes('.test.') ? [join(dir, e.name)] : [],
  );

describe('keyboard focus outline', () => {
  it('no class string removes the outline and restores only its width on focus', () => {
    const broken: string[] = [];
    for (const f of files(join(process.cwd(), 'src'))) {
      for (const literal of readFileSync(f, 'utf8').match(/"[^"\n]*"|'[^'\n]*'|`[^`]*`/g) ?? []) {
        const removes = /(^|[\s"'`])outline-(none|hidden)\b/.test(literal);
        const widths = literal.match(/(?:^|[\s"'`])((?:[\w-]+:)*focus(?:-visible|-within)?):outline-\d/g) ?? [];
        for (const w of widths) {
          const variant = w.trim().replace(/^["'`]/, '').replace(/:outline-\d$/, '');
          if (removes && !literal.includes(`${variant}:outline-solid`)) broken.push(`${f}: ${variant}`);
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
