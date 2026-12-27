/** What the server says when casting fails, in words that tell somebody what to do. */
export function castErrorText(error: unknown, device: string): string {
  // The API client adds a reference to errors of the server: "tv_not_responding (reference 1a2b3c4d)".
  const code = String((error as { message?: unknown } | null)?.message || '').split(' ')[0];
  if (code === 'device_has_no_screen') return `${device} is a speaker without a screen. Choose a TV.`;
  if (code === 'cast_session_forbidden') return `Somebody else is using ${device} now.`;
  if (code === 'cast_home_only') return `You can only cast to ${device} at home.`;
  if (code === 'cast_no_public_address') return `${device} cannot reach this Aerie: it has no address on the internet.`;
  if (code === 'unknown_device' || code === 'tv_not_responding' || code === 'tv_did_not_start') return `${device} does not answer. Is it switched on? If it asks for permission, choose Allow.`;
  if (code === 'tv_cannot_jump') return `${device} could not go to the place where you stopped. Try again, or start from the beginning.`;
  if (code === 'tv_cannot_play_this' || code.startsWith('tv_refused_')) return `${device} cannot play this one.`;
  return `${device} did not start. Try again.`;
}

/** An older Android app cannot look on the phone's own network, so say what helps. */
export function noCastDeviceText(text: string): string {
  const app = window.CloudBoxNative;
  return app && !app.castDiscover ? `${text} Not at the home of this Aerie? Then install the newest Aerie app to cast.` : text;
}

/** On window: the phone found one more device after the list was given. */
export const CAST_DEVICES_CHANGED = 'aerie:cast-devices';
