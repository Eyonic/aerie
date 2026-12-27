// The vase paintings of the "Attic vase" look: one drawing per named place.
// The files are in public/art, each in a normal and a double size.
import React from 'react';

export type VaseArtName =
  | 'eagle'          // Home greeting, standing on a short run of key pattern
  | 'signIn'         // Login, Join and first start
  | 'emptyDownloads' // nothing on its way
  | 'emptyMusic'     // no music yet
  | 'bookCover';     // an audiobook without a cover

type ArtProps = { className?: string };

/** To fill a slot, put a component here that draws the picture and takes `className`. */
const picture = (file: string, width: number, height: number, own = '') => function Picture({ className }: ArtProps) {
  return <img src={`/art/${file}.webp`} srcSet={`/art/${file}.webp 1x, /art/${file}-2x.webp 2x`} width={width} height={height}
    alt="" decoding="async" draggable={false} className={`${className || ''} ${own}`} />;
};
const ART: Partial<Record<VaseArtName, React.ComponentType<ArtProps>>> = {
  eagle: picture('eagle', 228, 150, 'h-auto'),
  signIn: picture('athena-logo', 486, 640),
  emptyDownloads: picture('poseidon', 200, 260, '!w-auto h-[260px] mx-auto'),
  emptyMusic: picture('apollo', 200, 260, '!w-auto h-[260px] mx-auto'),
  bookCover: picture('calliope', 480, 480),
};

/** For a layout that has to know whether there is something to make room for. */
export const hasVaseArt = (name: VaseArtName) => !!ART[name];

/** Decoration only: hidden from screen readers and never in the way of a tap. */
export function VaseArt({ name, className }: { name: VaseArtName } & ArtProps) {
  const Picture = ART[name];
  if (!Picture) return null;
  return <span aria-hidden="true" className="contents pointer-events-none"><Picture className={className} /></span>;
}
