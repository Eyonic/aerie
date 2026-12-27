// Pure helpers for the image editor (pages/ImageEditor.tsx).

/** Turns what somebody typed into a safe base name without the .png ending. Names that start with a dot are hidden in Files. */
export function copyBaseName(typed: string, fallback: string): string {
  const clean = typed.replace(/[/\\]/g, '-').trim().replace(/\.png$/i, '').replace(/^[.\s]+/, '').trim();
  return clean || fallback;
}

/** "photo.png", or "photo (2).png" and so on when that name is taken, so a save never replaces a file. */
export function freeFileName(base: string, ext: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map(name => name.toLowerCase()));
  let name = `${base}.${ext}`;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).${ext}`;
  return name;
}

/** The dragged crop area, kept inside the picture and, when given, in the wanted ratio (width / height). */
export function cropArea(start: { x: number; y: number }, end: { x: number; y: number }, aspect: number | null, width: number, height: number) {
  const inside = (v: number, max: number) => Math.max(0, Math.min(max, v));
  const sx = inside(start.x, width), sy = inside(start.y, height);
  const left = end.x < sx, up = end.y < sy;
  let w = Math.abs(inside(end.x, width) - sx), h = Math.abs(inside(end.y, height) - sy);
  if (aspect) {
    h = w / aspect;
    const room = up ? sy : height - sy;
    if (h > room) { h = room; w = h * aspect; }
  }
  return { x: left ? sx - w : sx, y: up ? sy - h : sy, w, h };
}

/** Drops the oldest undo steps above the count or memory limit; the newest step always stays. */
export function trimHistory<T>(steps: T[], maxSteps: number, maxBytes: number, bytesOf: (step: T) => number): void {
  let bytes = steps.reduce((sum, step) => sum + bytesOf(step), 0);
  while (steps.length > 1 && (steps.length > maxSteps || bytes > maxBytes)) bytes -= bytesOf(steps.shift()!);
}
