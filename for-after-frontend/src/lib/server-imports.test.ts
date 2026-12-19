import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

// A server file that imports a value from a 'use client' module gets a client reference, not the value: calling it
// (DATE.test(...)) throws at request time, which neither typecheck nor jsdom tests notice. Components are fine.
const isClient = (file: string) => /^\s*['"]use client['"]/.test(readFileSync(file, 'utf8'));
const resolve = (spec: string) =>
  ['.tsx', '.ts', '/index.tsx', '/index.ts'].map((ext) => join('src', spec.slice(2)) + ext).find((f) => existsSync(f));

it('server files in src/app import only components from client modules', () => {
  const files = readdirSync('src/app', { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
    .map((f) => join('src/app', f))
    .filter((f) => !isClient(f));
  expect(files.length).toBeGreaterThan(20);
  const bad = files.flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/^import \{([^}]*)\} from '(@\/[^']+)'/gm)].flatMap(([, names, spec]) => {
      const target = resolve(spec!);
      if (!target || !isClient(target)) return [];
      return names!
        .split(',')
        .map((n) => n.trim())
        .filter((n) => n && !n.startsWith('type ') && !/^[A-Z]\w*[a-z]/.test(n)) // components are PascalCase
        .map((n) => `${file}: ${n} from ${spec}`);
    }),
  );
  expect(bad).toEqual([]);
});
