import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { emojiIconName, GameIcon, GAME_ICONS, IconText } from '../src/pages/steprace/GameIcon';

describe('painted StepRace icons', () => {
  it('has exactly 64 cells in the supplied order and scales both axes', () => {
    expect(GAME_ICONS).toHaveLength(64);
    expect(GAME_ICONS[8]).toBe('camera');
    expect(GAME_ICONS[63]).toBe('paint');
    const html = renderToStaticMarkup(<GameIcon name="paint" size={48} />);
    expect(html).toContain('background-position:-336px -336px');
    expect(html).toContain('background-size:384px 384px');
    expect(html).toContain('aria-hidden="true"');
  });
  it('covers every emoji in the server catalog and quest generator, including variation selectors', () => {
    for (const file of ['catalog', 'questgen']) {
      const source = readFileSync(new URL(`../../server/src/services/steprace/${file}.ts`, import.meta.url), 'utf8');
      const emoji = [...source.matchAll(/\p{Extended_Pictographic}(?:\uFE0F)?/gu)].map(match => match[0]);
      expect(emoji.length).toBeGreaterThan(10);
      for (const glyph of emoji) {
        expect(emojiIconName(glyph), `${file}: ${glyph}`).toBeTruthy();
        expect(emojiIconName(glyph.replace(/\uFE0F/g, '') + '\uFE0F')).toBe(emojiIconName(glyph));
      }
    }
  });
  it('keeps unknown emoji and replaces only known symbols in system text', () => {
    const html = renderToStaticMarkup(<IconText text="Ann 🎯 🦄" />);
    expect(html).toContain('data-game-icon="target"');
    expect(html).toContain('🦄');
    expect(renderToStaticMarkup(<GameIcon name="🦄" />)).toContain('🦄');
  });
});

it('paints only the final system emoji and preserves all display-name emoji verbatim', () => {
  const html = renderToStaticMarkup(<IconText lastOnly text="Ann 🔥 👨‍👩‍👧 cheered Jo 👋🏽 on! 🎉" />);
  expect(html).toContain('Ann 🔥 👨‍👩‍👧 cheered Jo 👋🏽 on! ');
  expect(html.match(/data-game-icon=/g)).toHaveLength(1);
  expect(html).toContain('data-game-icon="party"');
});
