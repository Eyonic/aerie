// Aerie menu icons (no external dependency, CSP-safe). 24 grid, 1.75 line, round ends, one clay part.
// The clay part uses var(--icon-accent, currentColor). Active icons have one colour (currentColor).
//
// ONE rule for `active`, applied to every icon:
//   The closed body becomes solid. What lies inside it (lines, signs, clay) becomes a cut and runs out
//   where it meets the edge. What lies outside it stays as drawn; a clay part there keeps 1.5 free of the body.
//   Two icons leave a detail out so they stay clear when small: Sheet its marked cell, Steps its laces.
//
// SIZE: 24 in the desktop side bar (22 if 24 does not fit the row), 22 in the phone bar. Not below 18.
//
// KEEP `NavIcon` APART FROM `Icon`. Use it only for the side bar, the bottom bar and page headings, and never
// merge it into Icon: these names mean something else there and are used as small buttons and labels.
//   More      Icon.More is the three-dots action menu (the bottom bar's More uses Icon.Grid: use NavIcon.More there)
//   Clock     here History; Icon.Clock also marks durations and versions
//   Download  here the Downloads page; Icon.Download is the plain save button
//   Folder, Image, Device            here Folder, AI Images, Devices
//   Star, Volume, Refresh, Crop      here Collections, Speakers, Folder Sync, AI Retouch
//   Bolt, Link                       here System Tasks, Integrations
//   PlusRequest is Requests; the plain Icon.Plus stays.
import React, { useId } from 'react';

type P = React.SVGProps<SVGSVGElement> & { size?: number; active?: boolean };
type Parts = {
  b: string;   // body                 B?: the same body closed / set free, for active
  B?: string;
  o?: string;  // open lines outside the body
  l?: string;  // lines inside the body    L?: the same lines run out to the edge, for active
  L?: string;
  d?: string;  // small signs inside the body
  f?: string;  // clay, filled             F?: run out to the edge, for active
  F?: string;
  s?: string;  // clay, line               S?: the same, for active
  S?: string;
  x?: boolean; // the clay part lies outside the body
};
const CLAY = 'var(--icon-accent, currentColor)';

const Outline = ({ b, o = '', l = '', d, f, s }: Parts) => (<>
  <path d={o + b + l} />
  {d && <path d={d} fill="currentColor" strokeWidth={0.75} />}
  {f && <path d={f} fill={CLAY} stroke={CLAY} strokeWidth={0.75} />}
  {s && <path d={s} stroke={CLAY} />}
</>);

const Solid = ({ q }: { q: Parts }) => {
  const id = 'nav' + useId().replace(/\W/g, '');
  const { b, B = b, o = '', l, L = l, d, f, F = f, s, S = s, x } = q;
  return (<>
    <mask id={id} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <g fill="none" stroke="#000" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
        <path d={B} fill="#fff" stroke="#fff" />
        {L && <path d={L} />}
        {d && <path d={d} fill="#000" strokeWidth={0.75} />}
        {F && <path d={F} fill="#000" strokeWidth={x ? 3.75 : 0.75} />}
        {S && <path d={S} strokeWidth={x ? 4.75 : 1.75} />}
        <path d={o + (x && S ? S : '')} stroke="#fff" />
        {x && f && <path d={f} fill="#fff" stroke="#fff" strokeWidth={0.75} />}
      </g>
    </mask>
    <path d="M0 0h24v24H0z" fill="currentColor" stroke="none" mask={`url(#${id})`} />
  </>);
};

const Ic = (q: Parts) => ({ size = 24, active = false, ...p }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" {...p}>{active ? <Solid q={q} /> : <Outline {...q} />}</svg>
);

export const NavIcon = {
  Dashboard: Ic({ b: 'M12 3 21 10.3H3zM5 10.3V18a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7.7z', L: 'M1 10.6H23', f: 'M10 19.8v-1.7c0-1.8.6-3 2-4 1.4 1 2 2.2 2 4v1.7z', F: 'M10 23v-4.9c0-1.8.6-3 2-4 1.4 1 2 2.2 2 4V23z' }), // Home
  Watch: Ic({ b: 'M3 14c2.2-3.6 5.3-5.4 9-5.4s6.8 1.8 9 5.4c-2.2 3.6-5.3 5.4-9 5.4S5.2 17.6 3 14z', o: 'M4.5 7.2c4.1-3.4 10.9-3.4 15 0', f: 'M9.7 14a2.3 2.3 0 1 1 4.6 0a2.3 2.3 0 1 1-4.6 0z' }),
  Listen: Ic({ b: 'M4.8 13.5L5.4 13.5A1.8 1.8 0 0 1 7.2 15.3L7.2 19.2A1.8 1.8 0 0 1 5.4 21L4.8 21A1.8 1.8 0 0 1 3 19.2L3 15.3A1.8 1.8 0 0 1 4.8 13.5zM18.6 13.5L19.2 13.5A1.8 1.8 0 0 1 21 15.3L21 19.2A1.8 1.8 0 0 1 19.2 21L18.6 21A1.8 1.8 0 0 1 16.8 19.2L16.8 15.3A1.8 1.8 0 0 1 18.6 13.5z', o: 'M3 15.5V12a9 9 0 0 1 18 0v3.5', s: 'M12 7.3v5.9M9 9.3v1.9M15 9.3v1.9', x: true }),
  Photos: Ic({ b: 'M5.5 4L18.5 4A2.5 2.5 0 0 1 21 6.5L21 17.5A2.5 2.5 0 0 1 18.5 20L5.5 20A2.5 2.5 0 0 1 3 17.5L3 6.5A2.5 2.5 0 0 1 5.5 4z', l: 'M3 17.6l5.5-5.5 4.2 4.3 2.6-2.6 5.1 5.1', L: 'M1 19.6l7.5-7.5 4.2 4.3 2.6-2.6 7.3 7.2', f: 'M13.8 8.9a2 2 0 1 1 4 0a2 2 0 1 1-4 0z' }),
  Files: Ic({ b: 'M3 18V6a2 2 0 0 1 2-2h4.1c.6 0 1.2.3 1.6.8L12.2 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', f: 'M8.9 16.7A5.61 5.61 0 0 1 14.9 10.8A5.61 5.61 0 0 1 8.9 16.7z' }),
  Folder: Ic({ b: 'M5.2 9L18.8 9A2.2 2.2 0 0 1 21 11.2L21 17.8A2.2 2.2 0 0 1 18.8 20L5.2 20A2.2 2.2 0 0 1 3 17.8L3 11.2A2.2 2.2 0 0 1 5.2 9z', B: 'M5.2 10.7L18.8 10.7A2.2 2.2 0 0 1 21 12.9L21 17.8A2.2 2.2 0 0 1 18.8 20L5.2 20A2.2 2.2 0 0 1 3 17.8L3 12.9A2.2 2.2 0 0 1 5.2 10.7z', f: 'M3.5 7.9V6.5c0-1.2.8-2 2.1-2h2.3c.8 0 1.4.3 1.8.9l1.7 2.5z', x: true }),
  Steps: Ic({ b: 'M7 16.8V9.4c0-.8.9-1.1 1.4-.5 1 1.2 2.6 1.1 3.5-.2.5-.8 1.5-.9 2.1-.1l2.6 3.9c.7.9 1.4 1.4 2.5 1.6 1.4.3 1.9 1.2 1.9 2.7zM7 16.8h14v1a2.2 2.2 0 0 1-2.2 2.2H9.2a2.2 2.2 0 0 1-2.2-2.2z', l: 'M14.3 9.4l-1.7 1.2M16.2 12.4l-1.7 1.2', L: 'M4 16.8H24', f: 'M6 10C5.8 7.2 4.5 5.1 2.2 4c-.2 2.7.5 4.8 2 6.3-.7 0-1.4-.2-2-.6.3 2.8 1.7 4.5 3.8 5z', x: true }),
  Library: Ic({ b: 'M4.2 4L5.8 4A1.2 1.2 0 0 1 7 5.2L7 18.8A1.2 1.2 0 0 1 5.8 20L4.2 20A1.2 1.2 0 0 1 3 18.8L3 5.2A1.2 1.2 0 0 1 4.2 4zM11.2 7L12.8 7A1.2 1.2 0 0 1 14 8.2L14 18.8A1.2 1.2 0 0 1 12.8 20L11.2 20A1.2 1.2 0 0 1 10 18.8L10 8.2A1.2 1.2 0 0 1 11.2 7z', f: 'M17.79 7.72L18.29 7.66A0.8 .8 0 0 1 19.18 8.35L20.51 19.17A0.8 .8 0 0 1 19.81 20.06L19.31 20.12A0.8 .8 0 0 1 18.42 19.43L17.09 8.61A0.8 .8 0 0 1 17.79 7.72z', x: true }),
  Create: Ic({ b: 'M4.4 14.3 15.1 3.6a1.9 1.9 0 0 1 2.7 0l2 2a1.9 1.9 0 0 1 0 2.7L9.1 19l-5.7 1z', l: 'M12.8 5.9l4.7 4.7', L: 'M12 5.1l6.3 6.3', f: 'M12.3 20.7c2.2-2.9 5-3.7 9.3-2.5-2.5.4-3.9 1.2-5.1 2.2-1.5 1.2-3 1.3-4.2.3z', x: true }),
  System: Ic({ b: 'M3 13.5a2.3 2.3 0 1 1 4.6 0a2.3 2.3 0 1 1-4.6 0zM16.4 14.5a2.3 2.3 0 1 1 4.6 0a2.3 2.3 0 1 1-4.6 0z', o: 'M5.3 3v8.2M5.3 15.8V21M18.7 3v9.2M18.7 16.8V21M12 3v2.5M12 10.5V21', f: 'M9.2 8a2.8 2.8 0 1 1 5.6 0a2.8 2.8 0 1 1-5.6 0z', x: true }),
  Admin: Ic({ b: 'M12 3c2.4 1.6 4.8 2.4 7.6 2.6v5.5c0 4.7-2.7 8-7.6 9.9-4.9-1.9-7.6-5.2-7.6-9.9V5.6C7.2 5.4 9.6 4.6 12 3z', f: 'M10.5 8.9a1.5 1.5 0 1 1 3 0a1.5 1.5 0 1 1-3 0zM8.9 15.7c.3-1.8 1.4-2.7 3.1-2.7s2.8.9 3.1 2.7z' }),
  Movie: Ic({ b: 'M3 11.7h18V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM4.01 6.85L18.24 3.57A1.2 1.2 0 0 1 19.68 4.47L20.19 6.71A1.2 1.2 0 0 1 19.3 8.15L5.07 11.43A1.2 1.2 0 0 1 3.63 10.53L3.11 8.29A1.2 1.2 0 0 1 4.01 6.85z', B: 'M3 13.9h18V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM4.01 6.85L18.24 3.57A1.2 1.2 0 0 1 19.68 4.47L20.01 5.93A1.2 1.2 0 0 1 19.12 7.37L4.89 10.65A1.2 1.2 0 0 1 3.45 9.75L3.11 8.29A1.2 1.2 0 0 1 4.01 6.85z', f: 'M9.13 6.8L11.37 6.28L10.57 9.03L8.33 9.55zM14.69 5.52L16.93 5L16.12 7.75L13.88 8.27z', F: 'M9.33 4.08L10.59 3.79L9.39 11.05L8.13 11.34zM14.88 2.8L16.15 2.51L14.95 9.77L13.68 10.06z' }), // Movies
  TV: Ic({ b: 'M5.5 4L18.5 4A2.5 2.5 0 0 1 21 6.5L21 14.5A2.5 2.5 0 0 1 18.5 17L5.5 17A2.5 2.5 0 0 1 3 14.5L3 6.5A2.5 2.5 0 0 1 5.5 4z', o: 'M7.7 17l-1.3 3.4M16.3 17l1.3 3.4', f: 'M10 7.53v5.94l4.95-2.97z' }), // TV Shows
  Video: Ic({ b: 'M5.4 6L13.1 6A2.4 2.4 0 0 1 15.5 8.4L15.5 15.6A2.4 2.4 0 0 1 13.1 18L5.4 18A2.4 2.4 0 0 1 3 15.6L3 8.4A2.4 2.4 0 0 1 5.4 6zM15.5 10.6 21 7.4v9.2l-5.5-3.2z', f: 'M7.15 12a2.1 2.1 0 1 1 4.2 0a2.1 2.1 0 1 1-4.2 0z' }), // Videos
  Music: Ic({ b: 'M4.1 17.4a3.6 3.6 0 1 1 7.2 0a3.6 3.6 0 1 1-7.2 0z', o: 'M11.3 17.4V3', f: 'M13.3 3.4A7.85 7.85 0 0 1 19.9 9A7.85 7.85 0 0 1 13.3 3.4z', x: true }),
  Book: Ic({ b: 'M7 3h11.3A1.7 1.7 0 0 1 20 4.7v14.6a1.7 1.7 0 0 1-1.7 1.7H6.7A2.7 2.7 0 0 1 4 18.3V6a3 3 0 0 1 3-3z', l: 'M4.1 18.8A2.7 2.7 0 0 1 6.8 17H20', L: 'M6 17h17', f: 'M7.7 10.7L7.9 10.7A1 1 0 0 1 8.9 11.7L8.9 12.9A1 1 0 0 1 7.9 13.9L7.7 13.9A1 1 0 0 1 6.7 12.9L6.7 11.7A1 1 0 0 1 7.7 10.7zM16.1 10.7L16.3 10.7A1 1 0 0 1 17.3 11.7L17.3 12.9A1 1 0 0 1 16.3 13.9L16.1 13.9A1 1 0 0 1 15.1 12.9L15.1 11.7A1 1 0 0 1 16.1 10.7z', s: 'M7.7 11.3V10.3a4.3 4.3 0 0 1 8.6 0v1' }), // Audiobooks
  Podcast: Ic({ b: 'M12 3L12 3A3.5 3.5 0 0 1 15.5 6.5L15.5 11A3.5 3.5 0 0 1 12 14.5L12 14.5A3.5 3.5 0 0 1 8.5 11L8.5 6.5A3.5 3.5 0 0 1 12 3z', o: 'M5 11.5a7 7 0 0 0 14 0', s: 'M12 18.5V21M8.5 21h7', x: true }), // Podcasts
  PlusRequest: Ic({ b: 'M17 11.2V5.4A2.4 2.4 0 0 0 14.6 3H6.4A2.4 2.4 0 0 0 4 5.4v13.2A2.4 2.4 0 0 0 6.4 21h4.8', B: 'M6.4 3L14.6 3A2.4 2.4 0 0 1 17 5.4L17 18.6A2.4 2.4 0 0 1 14.6 21L6.4 21A2.4 2.4 0 0 1 4 18.6L4 5.4A2.4 2.4 0 0 1 6.4 3z', d: 'M8.7 7.11v4.59l3.82-2.29z', s: 'M17.7 14.7v6.2M14.6 17.8h6.2', x: true }), // Requests
  Download: Ic({ b: 'M3 12c1.7 3 4.8 4.4 9 4.4s7.3-1.4 9-4.4c0 5.3-3 9-7.6 9h-2.8C6 21 3 17.3 3 12z', s: 'M12 3v9M8.9 9.1l3.1 3.1 3.1-3.1', x: true }), // Downloads
  Star: Ic({ b: 'M5.4 7L14.6 7A2.4 2.4 0 0 1 17 9.4L17 18.6A2.4 2.4 0 0 1 14.6 21L5.4 21A2.4 2.4 0 0 1 3 18.6L3 9.4A2.4 2.4 0 0 1 5.4 7z', o: 'M7.4 3h11.2A2.4 2.4 0 0 1 21 5.4v11.2', f: 'M10 10.5L11 12.82L13.52 13.06L11.62 14.73L12.17 17.19L10 15.9L7.83 17.19L8.38 14.73L6.48 13.06L9 12.82z' }), // Collections
  Clock: Ic({ b: 'M4 7.9A9 9 0 1 1 3.2 13.9', B: 'M12 3a9 9 0 1 1-9 9V11.85H10.75V3z', l: 'M12 7.5V12l3.2 2', s: 'M3.4 4.1v4.5h4.1', x: true }), // History
  Robot: Ic({ b: 'M3.9 3c3 .1 5.8.9 8.1 2.5C14.3 3.9 17.1 3.1 20.1 3c.6 1.9.9 4 .9 6.5 0 5.6-3.3 9-8.5 9h-1.1l-4.3 2.6v-3.5C4.4 16.1 3 13.3 3 9.5 3 7 3.3 4.9 3.9 3z', l: 'M5.4 10.3a2.3 2.3 0 1 1 4.6 0a2.3 2.3 0 1 1-4.6 0zM14 10.3a2.3 2.3 0 1 1 4.6 0a2.3 2.3 0 1 1-4.6 0z', f: 'M12 11.5A2.72 2.72 0 0 1 12 16.5A2.72 2.72 0 0 1 12 11.5z' }), // AI Assistant
  Doc: Ic({ b: 'M6.6 3h7.2L19 8.2v10.5A2.3 2.3 0 0 1 16.7 21H6.6a2.3 2.3 0 0 1-2.3-2.3V5.3A2.3 2.3 0 0 1 6.6 3z', l: 'M13.5 3.2v3.1a2.2 2.2 0 0 0 2.2 2.2h3.1', L: 'M13.5 1v5.3a2.2 2.2 0 0 0 2.2 2.2H21', s: 'M8 13h7.2M8 17h4' }), // Documents
  Sheet: Ic({ b: 'M5.5 4L18.5 4A2.5 2.5 0 0 1 21 6.5L21 17.5A2.5 2.5 0 0 1 18.5 20L5.5 20A2.5 2.5 0 0 1 3 17.5L3 6.5A2.5 2.5 0 0 1 5.5 4z', l: 'M3 9.3h18M3 14.7h18M9.5 4V20', L: 'M1 9.3H23M1 14.7H23M9.5 2V22', f: 'M10.75 10.55h9v2.9h-9z', F: '' }), // Spreadsheets
  Brush: Ic({ b: 'M12 3a9 9 0 1 0 0 18c1.5 0 2.2-1 1.9-2.2-.4-1.7.6-2.8 2.3-2.8H18a3 3 0 0 0 3-3.2C20.6 7 16.7 3 12 3z', d: 'M6.8 13a0.8 .8 0 1 1 1.6 0a0.8 .8 0 1 1-1.6 0zM8.5 8.3a0.8 .8 0 1 1 1.6 0a0.8 .8 0 1 1-1.6 0z', f: 'M12.9 8.2a2 2 0 1 1 4 0a2 2 0 1 1-4 0z' }), // Creative Studio
  Image: Ic({ b: 'M11.5 4h-6A2.5 2.5 0 0 0 3 6.5v11A2.5 2.5 0 0 0 5.5 20h13a2.5 2.5 0 0 0 2.5-2.5v-5', B: 'M11.5 4h-6A2.5 2.5 0 0 0 3 6.5v11A2.5 2.5 0 0 0 5.5 20h13a2.5 2.5 0 0 0 2.5-2.5v-5L16 9z', l: 'M3 17.8l5-5.2 4.2 4.2 2.6-2.6 5.6 4.75', L: 'M1 19.9l7-7.3 4.2 4.2 2.6-2.6 7.3 6.7', f: 'M17.4 2.5Q18.14 5.86 21.5 6.6Q18.14 7.34 17.4 10.7Q16.66 7.34 13.3 6.6Q16.66 5.86 17.4 2.5z', x: true }), // AI Images
  Crop: Ic({ b: 'M7.5 6L16.5 6A1.5 1.5 0 0 1 18 7.5L18 16.5A1.5 1.5 0 0 1 16.5 18L7.5 18A1.5 1.5 0 0 1 6 16.5L6 7.5A1.5 1.5 0 0 1 7.5 6z', o: 'M6 3v5M3 6h5M18 21v-5M21 18h-5', f: 'M12 8.3Q12.67 11.33 15.7 12Q12.67 12.67 12 15.7Q11.33 12.67 8.3 12Q11.33 11.33 12 8.3z' }), // AI Retouch
  MusicSpark: Ic({ b: 'M5.5 18.1a2.8 2.8 0 1 1 5.6 0a2.8 2.8 0 1 1-5.6 0zM15.4 16.1a2.8 2.8 0 1 1 5.6 0a2.8 2.8 0 1 1-5.6 0z', o: 'M11.1 18.1V5.3L21 3.3v12.8', f: 'M5.7 3.7Q6.28 6.32 8.9 6.9Q6.28 7.48 5.7 10.1Q5.12 7.48 2.5 6.9Q5.12 6.32 5.7 3.7z', x: true }), // AI Music Studio
  Settings: Ic({ b: 'M18.36 10.24L20.94 10.28A9.1 9.1 0 0 1 20.94 13.72L18.36 13.76A6.6 6.6 0 0 1 17.74 15.25L17.74 15.25L19.53 17.1A9.1 9.1 0 0 1 17.1 19.53L15.25 17.74A6.6 6.6 0 0 1 13.76 18.36L13.76 18.36L13.72 20.94A9.1 9.1 0 0 1 10.28 20.94L10.24 18.36A6.6 6.6 0 0 1 8.75 17.74L8.75 17.74L6.9 19.53A9.1 9.1 0 0 1 4.47 17.1L6.26 15.25A6.6 6.6 0 0 1 5.64 13.76L5.64 13.76L3.06 13.72A9.1 9.1 0 0 1 3.06 10.28L5.64 10.24A6.6 6.6 0 0 1 6.26 8.75L6.26 8.75L4.47 6.9A9.1 9.1 0 0 1 6.9 4.47L8.75 6.26A6.6 6.6 0 0 1 10.24 5.64L10.24 5.64L10.28 3.06A9.1 9.1 0 0 1 13.72 3.06L13.76 5.64A6.6 6.6 0 0 1 15.25 6.26L15.25 6.26L17.1 4.47A9.1 9.1 0 0 1 19.53 6.9L17.74 8.75A6.6 6.6 0 0 1 18.36 10.24z', f: 'M9.5 12a2.5 2.5 0 1 1 5 0a2.5 2.5 0 1 1-5 0z' }),
  Bell: Ic({ b: 'M12 3a6.1 6.1 0 0 0-6.1 6.1c0 3.3-.9 5-2.3 6.6-.4.5-.1 1.2.6 1.2h15.6c.7 0 1-.7.6-1.2-1.4-1.6-2.3-3.3-2.3-6.6A6.1 6.1 0 0 0 12 3z', f: 'M8.2 19.65h7.6c-.9 1.2-2.2 1.8-3.8 1.8s-2.9-.6-3.8-1.8z', x: true }), // Action Centre
  Device: Ic({ b: 'M21 7V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h6.5M16.7 10.5L19.3 10.5A1.7 1.7 0 0 1 21 12.2L21 19.3A1.7 1.7 0 0 1 19.3 21L16.7 21A1.7 1.7 0 0 1 15 19.3L15 12.2A1.7 1.7 0 0 1 16.7 10.5z', B: 'M21 7.2V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h6.7V9.7a2.5 2.5 0 0 1 2.5-2.5zM16.7 10.5L19.3 10.5A1.7 1.7 0 0 1 21 12.2L21 19.3A1.7 1.7 0 0 1 19.3 21L16.7 21A1.7 1.7 0 0 1 15 19.3L15 12.2A1.7 1.7 0 0 1 16.7 10.5z', o: 'M7.5 20.5h4', s: 'M5.9 10.5h4.6M8.4 8.4l2.1 2.1-2.1 2.1' }), // Devices
  Volume: Ic({ b: 'M7.6 3L16.4 3A2.6 2.6 0 0 1 19 5.6L19 18.4A2.6 2.6 0 0 1 16.4 21L7.6 21A2.6 2.6 0 0 1 5 18.4L5 5.6A2.6 2.6 0 0 1 7.6 3z', d: 'M11.2 7.2a0.8 .8 0 1 1 1.6 0a0.8 .8 0 1 1-1.6 0z', f: 'M9.5 14.3a2.5 2.5 0 1 1 5 0a2.5 2.5 0 1 1-5 0z' }), // Speakers
  Refresh: Ic({ b: 'M3 18V6a2 2 0 0 1 2-2h4.1c.6 0 1.2.3 1.6.8L12.2 7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', s: 'M8.5 12h6.5l-1.8-1.8M15.5 15.7H9l1.8 1.8' }), // Folder Sync
  TimeMachine: Ic({ b: 'M5.5 4.5L18.5 4.5A2.5 2.5 0 0 1 21 7L21 18.5A2.5 2.5 0 0 1 18.5 21L5.5 21A2.5 2.5 0 0 1 3 18.5L3 7A2.5 2.5 0 0 1 5.5 4.5z', o: 'M8 2.9v3M16 2.9v3', l: 'M3 9.7h18', L: 'M1 9.7h22', s: 'M16 15.3H8.3M10.9 12.7l-2.6 2.6 2.6 2.6' }), // Time Machine
  GetApps: Ic({ b: 'M8.6 3L15.4 3A2.6 2.6 0 0 1 18 5.6L18 18.4A2.6 2.6 0 0 1 15.4 21L8.6 21A2.6 2.6 0 0 1 6 18.4L6 5.6A2.6 2.6 0 0 1 8.6 3z', d: 'M11.2 17.8h1.6', s: 'M12 7v6.5M9.5 11.2l2.5 2.5 2.5-2.5' }), // Get the Apps
  Users: Ic({ b: 'M5.5 7.8a3.7 3.7 0 1 1 7.4 0a3.7 3.7 0 1 1-7.4 0zM3 20c.2-3.7 2.6-5.7 6.2-5.7s6 2 6.2 5.7z', f: 'M15.5 9.2a1.8 1.8 0 1 1 3.6 0a1.8 1.8 0 1 1-3.6 0zM17.4 13.5c2.2.2 3.6 1.9 3.8 4.9h-2.6c-.2-1.9-.7-3.4-1.7-4.7z', x: true }),
  Monitor: Ic({ b: 'M5.5 4L18.5 4A2.5 2.5 0 0 1 21 6.5L21 17.5A2.5 2.5 0 0 1 18.5 20L5.5 20A2.5 2.5 0 0 1 3 17.5L3 6.5A2.5 2.5 0 0 1 5.5 4z', s: 'M7 12.6h1.7l2-3.9 2.7 6.6 1.7-2.7H17' }), // Monitoring
  Bolt: Ic({ b: 'M5.5 3L18.5 3A2.5 2.5 0 0 1 21 5.5L21 18.5A2.5 2.5 0 0 1 18.5 21L5.5 21A2.5 2.5 0 0 1 3 18.5L3 5.5A2.5 2.5 0 0 1 5.5 3z', l: 'M14 8.7h3M14 15.3h3', s: 'M6.8 8.7l1.6 1.6 2.9-3.3M6.8 15.3l1.6 1.6 2.9-3.3' }), // System Tasks
  Backup: Ic({ b: 'M3 6v11.8c0 1.6 2.7 2.9 6.3 3.1M19 6v5M3 6a8 3 0 1 1 16 0A8 3 0 1 1 3 6z', B: 'M3 6v11.8c0 1.7 3.6 3 8 3s8-1.3 8-3V6c0-1.7-3.6-3-8-3S3 4.3 3 6z', l: 'M3 11.9c0 1.7 3.6 3 8 3', L: 'M1 6c.7 2 4.9 3.3 10 3.3S20.3 8 21 6M1 11.9c.7 2 4.9 3.3 10 3.3', s: 'M13.1 18.1l2.9 2.9 5-5.6', x: true }), // Backups
  Tools: Ic({ b: 'M4.3 4h1.9a1.3 1.3 0 0 1 1.3 1.3V20H4.3A1.3 1.3 0 0 1 3 18.7V5.3A1.3 1.3 0 0 1 4.3 4zM7.5 7h3.2A1.3 1.3 0 0 1 12 8.3v10.4a1.3 1.3 0 0 1-1.3 1.3H7.5z', L: 'M7.6 1V23', f: 'M17.7 20.5V11.7A3 3 0 0 1 16.6 6.4V8.9h3.4V6.4A3 3 0 0 1 18.9 11.7V20.5z', x: true }), // Library Tools
  Link: Ic({ b: 'M6 8.8h12v3.7a6 6 0 0 1-12 0z', B: 'M6 10.5h12v2a6 6 0 0 1-12 0z', o: 'M12 18.5V21', s: 'M9.3 3v4.9M14.7 3v4.9', S: 'M9.3 3v3.9M14.7 3v3.9', x: true }), // Integrations
  Search: Ic({ b: 'M3 10a7 7 0 1 1 14 0a7 7 0 1 1-14 0z', l: 'M6.7 10A3.3 3.3 0 0 1 10 6.7', f: 'M15.5 15.5A6.55 6.55 0 0 1 21.4 21.4A6.55 6.55 0 0 1 15.5 15.5z', x: true }),
  Send: Ic({ b: 'M20.9 3.1 14.8 20.3a.6.6 0 0 1-1.1 0l-3.3-6.7-6.7-3.3a.6.6 0 0 1 0-1.1z', s: 'M10.5 13.5l5-5' }),
  Cast: Ic({ b: 'M3 9.2V6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-5.3', B: 'M3 9.8V6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5H13.2A10.2 10.2 0 0 0 3 9.8z', s: 'M3 13.6A6.4 6.4 0 0 1 9.4 20M3 17.4A2.6 2.6 0 0 1 5.6 20', x: true }),
  More: Ic({ b: 'M5 3L8 3A2 2 0 0 1 10 5L10 8A2 2 0 0 1 8 10L5 10A2 2 0 0 1 3 8L3 5A2 2 0 0 1 5 3zM16 3L19 3A2 2 0 0 1 21 5L21 8A2 2 0 0 1 19 10L16 10A2 2 0 0 1 14 8L14 5A2 2 0 0 1 16 3zM5 14L8 14A2 2 0 0 1 10 16L10 19A2 2 0 0 1 8 21L5 21A2 2 0 0 1 3 19L3 16A2 2 0 0 1 5 14z', f: 'M14 21A6.67 6.67 0 0 1 21 14A6.67 6.67 0 0 1 14 21z', x: true }),
};

export type NavIconName = keyof typeof NavIcon;
