import React from 'react';

export const GAME_ICONS = [
  'coin', 'flame', 'pin', 'stopwatch', 'gift', 'lock', 'shoe', 'boot',
  'camera', 'megaphone', 'chat', 'sunrise', 'chart', 'map', 'compass', 'calendar',
  'target', 'check', 'road', 'film', 'trophy', 'medal', 'bronze', 'gold',
  'mountain', 'owl', 'broom', 'volcano', 'star', 'sparkle', 'crown', 'flag',
  'leg', 'wall', 'arm', 'walk', 'meditate', 'foot', 'stairs', 'stretch',
  'bridge', 'chair', 'dog', 'plant', 'bag', 'bell', 'globe', 'party',
  'wave', 'moon', 'rocket', 'turtle', 'coffee', 'heart', 'tools', 'mailbox',
  'bulb', 'shield', 'chest', 'chestopen', 'hourglass', 'footprints', 'signal', 'paint',
] as const;
export type GameIconName = typeof GAME_ICONS[number];
const EMOJI: Record<string, GameIconName> = {
  '🪙': 'coin', '🔥': 'flame', '📍': 'pin', '⏱': 'stopwatch', '🎁': 'gift', '🔒': 'lock', '👟': 'shoe', '🥾': 'boot',
  '📸': 'camera', '📷': 'camera', '📣': 'megaphone', '💬': 'chat', '🌤': 'sunrise', '🌅': 'sunrise', '📈': 'chart', '🗺': 'map', '🧭': 'compass', '🗓': 'calendar', '📅': 'calendar',
  '🎯': 'target', '✅': 'check', '🛣': 'road', '🛤': 'road', '🎞': 'film', '🏆': 'trophy', '🏅': 'medal', '🥉': 'bronze', '🥇': 'gold',
  '⛰': 'mountain', '🏔': 'mountain', '🦉': 'owl', '🧹': 'broom', '🌋': 'volcano', '⭐': 'star', '✨': 'sparkle', '👑': 'crown', '🏁': 'flag',
  '🦵': 'leg', '🧱': 'wall', '💪': 'arm', '🚶': 'walk', '🧘': 'meditate', '🦶': 'foot', '🪜': 'stairs', '🤸': 'stretch',
  '🌉': 'bridge', '🪑': 'chair', '🐕': 'dog', '🌱': 'plant', '🛍': 'bag', '🔔': 'bell', '🌍': 'globe', '🎉': 'party',
  '👋': 'wave', '💤': 'moon', '🌙': 'moon', '🚀': 'rocket', '🐢': 'turtle', '☕': 'coffee', '❤': 'heart', '🛠': 'tools', '📭': 'mailbox',
  '💡': 'bulb', '🛡': 'shield', '⏳': 'hourglass', '👣': 'footprints', '📡': 'signal', '🎨': 'paint', '⬆': 'chart',
  '👨‍👩‍👧': 'heart', '👁': 'signal', '🗑': 'broom',
  '👏': 'party', '😂': 'party', '😮': 'sparkle',
};
export const emojiIconName = (emoji: string): GameIconName | undefined => EMOJI[emoji.replace(/\uFE0F/g, '')];
const emojiPattern = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*/gu;

/** A transparent 96px cell in the 8 × 8 painted sprite. Unknown emoji survives. */
export function GameIcon({ name, size = 20, className = '' }: { name: string; size?: number; className?: string }) {
  const resolved = emojiIconName(name) || name;
  const index = GAME_ICONS.indexOf(resolved as GameIconName);
  return <span aria-hidden="true" data-game-icon={index < 0 ? undefined : resolved} className={`inline-block shrink-0 align-middle ${className}`}
    style={{ width: size, height: size, ...(index < 0 ? { fontSize: size } : {
      backgroundImage: 'url(/art/steprace/icons.webp)', backgroundSize: `${size * 8}px ${size * 8}px`,
      backgroundPosition: `${-(index % 8) * size}px ${-Math.floor(index / 8) * size}px`, backgroundRepeat: 'no-repeat',
    }) }}>{index < 0 ? name : null}</span>;
}

/** Only for app-authored labels/system lines. Never apply to personal messages or reactions. */
export function IconText({ text, size = 20, lastOnly = false }: { text: string | null | undefined; size?: number; lastOnly?: boolean }) {
  const parts: React.ReactNode[] = [];
  let from = 0;
  const matches = [...(text || '').matchAll(emojiPattern)];
  for (const match of (lastOnly ? matches.slice(-1) : matches)) {
    const at = match.index!;
    parts.push(text!.slice(from, at));
    parts.push(emojiIconName(match[0]) ? <GameIcon key={at} name={match[0]} size={size} /> : match[0]);
    from = at + match[0].length;
  }
  parts.push((text || '').slice(from));
  return <>{parts}</>;
}

/** These form symbols are outside the artwork's fixed 64-cell vocabulary. */
export function GenderIcon({ sex, size = 20 }: { sex?: string | null; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" className="inline-block shrink-0 align-middle" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    {sex === 'female' ? <><circle cx="12" cy="8" r="5" /><path d="M12 13v8M8 17h8" /></>
      : sex === 'male' ? <><circle cx="9" cy="15" r="5" /><path d="m13 11 7-7M14 4h6v6" /></>
        : <><circle cx="12" cy="7" r="3" /><path d="M6 21v-3a6 6 0 0 1 12 0v3" /></>}
  </svg>;
}
