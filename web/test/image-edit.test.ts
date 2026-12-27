import { describe, expect, it } from 'vitest';
import { copyBaseName, cropArea, freeFileName, trimHistory } from '../src/lib/image-edit';

describe('image editor helpers', () => {
  it('never picks a name that is already used', () => {
    expect(freeFileName('cat-edited', 'png', [])).toBe('cat-edited.png');
    expect(freeFileName('cat-edited', 'png', ['Cat-Edited.PNG', 'cat-edited (2).png'])).toBe('cat-edited (3).png');
  });
  it('makes a usable name from what was typed', () => {
    expect(copyBaseName(' beach.png ', 'x')).toBe('beach');
    expect(copyBaseName('2026/07 beach', 'x')).toBe('2026-07 beach');
    expect(copyBaseName('..', 'x-edited')).toBe('x-edited');
    expect(copyBaseName('.hidden', 'x')).toBe('hidden');
    expect(copyBaseName('  ', 'x-edited')).toBe('x-edited');
  });
  it('keeps the crop inside the picture', () => {
    expect(cropArea({ x: 100, y: 100 }, { x: -60, y: 300 }, null, 1200, 900)).toEqual({ x: 0, y: 100, w: 100, h: 200 });
    expect(cropArea({ x: -30, y: -30 }, { x: 5000, y: 5000 }, null, 1200, 900)).toEqual({ x: 0, y: 0, w: 1200, h: 900 });
    expect(cropArea({ x: 0, y: 800 }, { x: 600, y: 850 }, 1, 1200, 900)).toEqual({ x: 0, y: 800, w: 100, h: 100 });
    expect(cropArea({ x: 600, y: 200 }, { x: 0, y: 0 }, 1, 1200, 900)).toEqual({ x: 400, y: 0, w: 200, h: 200 });
  });
  it('limits undo by memory but always keeps the last step', () => {
    const steps = [50, 50, 50, 50];
    trimHistory(steps, 14, 120, n => n);
    expect(steps).toEqual([50, 50]);
    const huge = [500];
    trimHistory(huge, 14, 120, n => n);
    expect(huge).toEqual([500]);
    const many = [1, 2, 3, 4];
    trimHistory(many, 3, 1000, n => n);
    expect(many).toEqual([2, 3, 4]);
  });
});
