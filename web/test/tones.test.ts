import { describe, expect, it } from 'vitest';
import config from '../tailwind.config.js';
import { TONE, textOn } from '../src/lib/tones';

describe('inline colours', () => {
  it('repeat the theme tokens they stand for', () => {
    const colors = config.theme.extend.colors as Record<string, any>;
    const { ochre, rose, steel, ...tokens } = TONE;
    expect(tokens).toEqual({
      clay: colors.brand[500], lightClay: colors.brand[400], bone: colors.white, quiet: colors.slate[400],
      ink: colors.ink[950], panel: colors.ink[850], edge: colors.edge,
      done: colors.accent.green, warning: colors.accent.amber, error: colors.accent.red, sea: colors.accent.cyan,
    });
    expect(new Set([ochre, rose, steel, ...Object.values(tokens)]).size).toBe(Object.keys(TONE).length);
  });

  it('put readable text on a colour somebody picked', () => {
    expect(textOn('#f59e0b')).toBe('text-ink-950');
    expect(textOn('#1e3a8a')).toBe('text-white');
    expect(textOn('not a colour')).toBe('text-white');
  });
});
