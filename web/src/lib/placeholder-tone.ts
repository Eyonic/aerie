// Flat background for a tile without a picture. The same name always gets the
// same tone, so a grid of them is not one identical grey block.
const TONES = [
  'bg-brand-900',
  'bg-accent-cyan/25',
  'bg-ink-500',
  'bg-accent-green/25',
  'bg-brand-800',
  'bg-accent-amber/25',
];

export function placeholderTone(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return TONES[h % TONES.length];
}
