import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { modalAnimationClasses } from '../src/components/ui';

describe('media detail layout stability', () => {
  it('offers an opacity-only modal surface that never scales its contents', () => {
    expect(modalAnimationClasses('fade')).toEqual({
      overlay: 'animate-opacity-in',
      surface: '',
    });
    expect(modalAnimationClasses('scale').surface).toBe('animate-scale-in');
  });

  it('keeps movie and show detail artwork on the stable modal path', () => {
    const ui = readFileSync(new URL('../src/components/ui.tsx', import.meta.url), 'utf8');
    const movies = readFileSync(new URL('../src/pages/Movies.tsx', import.meta.url), 'utf8');
    const shows = readFileSync(new URL('../src/pages/TVShows.tsx', import.meta.url), 'utf8');

    expect(movies).toContain('size="xl" motion="fade"');
    expect(shows).toContain('size="xl" motion="fade"');
    expect(movies).toMatch(/self-start[^"\n]*aspect-\[2\/3\]/);
    expect(ui).toContain('min-h-0 p-5 overflow-y-auto [scrollbar-gutter:stable]');
    expect(movies).not.toMatch(/max-h-\[[^\n]+overflow-y-auto/);
    expect(shows).not.toMatch(/max-h-\[[^\n]+overflow-y-auto/);
  });
});
