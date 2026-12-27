import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/styles/index.css', import.meta.url), 'utf8');

describe('touch targets', () => {
  const block = css.match(/@media \(pointer: coarse\) \{\n {2}:where[\s\S]*?\n\}\n/)?.[0] || '';

  it('gives every compact control a larger, bounded area on touch screens only', () => {
    for (const kind of ['[class~="btn"]', '[class*="btn-"]', 'button.chip', 'a.chip', '.icon-btn', '[role="tab"]', '.tap']) expect(block).toContain(kind);
    expect(block).toContain('max(-7px, (100% - 44px) / 2)');
    expect(css.split('44px) / 2)').length - 1).toBe(2);
  });

  it('never moves a control that is placed with a utility class', () => {
    for (const line of block.split('\n').filter(l => /^ {2}\S.*\{/.test(l))) expect(line.trim()).toMatch(/^:where\(/);
  });

  it('keeps sideways rows from scrolling up and down', () => {
    expect(block).toMatch(/\.overflow-x-auto:has\(.*overflow-y: hidden/);
  });
});
