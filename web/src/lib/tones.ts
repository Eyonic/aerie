// Colours for the places that cannot use a Tailwind class: inline styles, SVG
// strokes and tints made with an alpha suffix (`${TONE.clay}22`).
// The first group repeats the theme tokens; tones.test.ts keeps the two in step.
export const TONE = {
  clay: '#DE7A4A',    // brand-500: where you are, what to press, progress
  lightClay: '#EC8E60', // brand-400: links, and what is switched on
  bone: '#F3EADB',    // white: main text
  quiet: '#B8A898',   // slate-400: neutral, not in use
  ink: '#13100E',     // ink-950: page, and text on clay
  panel: '#1D1815',   // ink-850
  edge: '#8A7565',    // outline
  done: '#A9C77A',    // accent-green
  warning: '#F2CF5B', // accent-amber
  error: '#FF7A9A',   // accent-red
  sea: '#8FC1B5',     // accent-cyan
  // Only to tell kinds of things apart. All reach 6:1 on a panel.
  ochre: '#D9A441',
  rose: '#E39A93',
  steel: '#9FB3C8',
} as const;

/** Black or bone text, whichever reads best on a colour somebody picked (avatars). */
export function textOn(color: string): string {
  const hex = /^#([0-9a-f]{6})$/i.exec(color)?.[1];
  if (!hex) return 'text-white';
  const [r, g, b] = [0, 2, 4].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  // 0.169: where ink-950 and bone are equally far away.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.169 ? 'text-ink-950' : 'text-white';
}
