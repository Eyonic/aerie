import { useEffect, useState } from 'react';

// Navigation/chrome labels only — pages themselves stay English. Every label the
// sidebar, bottom bar and "More" sheet can show must have an entry here (a test
// walks the nav and checks).
const nl: Record<string, string> = {
  'Watch': 'Kijken', 'Listen': 'Luisteren', 'Library': 'Bibliotheek', 'Users & server': 'Gebruikers & server',
  Dashboard: 'Dashboard', Files: 'Bestanden', Media: 'Media', Photos: "Foto's", Videos: "Video's", Movies: 'Films',
  'TV Shows': 'TV-series', Music: 'Muziek', Speakers: 'Speakers', Audiobooks: 'Luisterboeken', Podcasts: 'Podcasts', 'Request Movies': 'Media aanvragen',
  Requests: 'Aanvragen', Downloads: 'Downloads',
  Collections: 'Collecties', History: 'Geschiedenis', Create: 'Maken', Documents: 'Documenten', Spreadsheets: 'Spreadsheets',
  'Image Editor': 'Afbeeldingseditor', 'AI Retouch': "Foto's bewerken", 'PhotoCraft': 'PhotoCraft', 'Creative Studio': 'Creatieve studio',
  'AI Images': 'AI-afbeeldingen', 'AI Image Studio': 'AI-afbeeldingen', 'AI Music Studio': 'AI-muziek', 'AI Assistant': 'AI-assistent',
  System: 'Systeem', Jobs: 'Taken', 'Action Centre': 'Actiecentrum', Automations: 'Automatiseringen', 'System Tasks': 'Systeemtaken',
  Backups: 'Back-ups', 'Folder Sync': 'Mappen syncen', 'Devices & Continuity': 'Apparaten', 'Time Machine': 'Tijdmachine',
  Monitoring: 'Serverstatus', 'Library Tools': 'Bibliotheek beheren', Admin: 'Beheer', Integrations: 'Integraties', Settings: 'Instellingen',
  'Get the Apps': 'Apps downloaden', Steps: 'Stappen', Home: 'Start', More: 'Meer', Search: 'Zoeken', 'Search everything…': 'Alles doorzoeken…',
  Devices: 'Apparaten', 'Sign out': 'Uitloggen', 'private cloud': 'privécloud', 'On this day': 'Op deze dag',
  'Not enabled for your account': 'Niet ingeschakeld voor je account', 'Sleep timer': 'Slaaptimer',
};

export function translate(value: string, lang = document.documentElement.lang) { return lang === 'nl' ? nl[value] || value : value; }
export function hasTranslation(value: string) { return Object.prototype.hasOwnProperty.call(nl, value); }

/** BCP-47 locale for Intl formatting, following the user's language choice. */
export function currentLocale(lang = typeof document !== 'undefined' ? document.documentElement.lang : 'en'): string | undefined {
  // English keeps the browser's own locale (date order etc.) as before.
  return lang === 'nl' ? 'nl-NL' : undefined;
}

export function formatLocaleNumber(value: number, options?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(currentLocale(), options).format(value);
}

export function useLanguage() {
  const [lang, setLang] = useState(() => document.documentElement.lang || 'en');
  useEffect(() => { const on = (e: Event) => setLang((e as CustomEvent).detail || document.documentElement.lang); window.addEventListener('aerie-language', on); return () => window.removeEventListener('aerie-language', on); }, []);
  return { lang, t: (value: string) => translate(value, lang) };
}
