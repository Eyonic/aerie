import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const brandedViews = [
  '../src/components/Layout.tsx',
  '../src/pages/Join.tsx',
  '../src/pages/Login.tsx',
  '../src/pages/SharePage.tsx',
];

describe('Aerie in-app branding', () => {
  it('uses the current crest everywhere instead of the retired placeholder', () => {
    const sources = brandedViews.map(path => readFileSync(new URL(path, import.meta.url), 'utf8'));

    expect(sources.join('\n')).not.toContain('/logo.svg');
    expect(sources.flatMap(source => source.match(/\/logo\.png\?v=3/g) ?? [])).toHaveLength(5);
  });

  it('ships the crest asset as a valid PNG', () => {
    const crest = readFileSync(new URL('../public/logo.png', import.meta.url));

    expect(crest.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });
});
