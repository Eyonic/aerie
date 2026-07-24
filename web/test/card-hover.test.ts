import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(new URL('../src/styles/index.css', import.meta.url), 'utf8');

function componentRule(name: string): string {
  const match = styles.match(new RegExp(`\\.${name}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`Missing .${name} component rule`);
  return match[1];
}

describe('stable card hover feedback', () => {
  it('never moves or resizes a card when hover changes during scrolling', () => {
    const rule = componentRule('card-hover').replace(/\/\*[\s\S]*?\*\//g, '');

    expect(rule).toContain('transition-colors');
    expect(rule).not.toMatch(/transition-all|translate|scale/);
  });
});
