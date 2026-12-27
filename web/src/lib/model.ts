// Aerie shared contract — types used by both server and web.
// This is the load-bearing interface. Feature agents build against these.

export type Role = 'admin' | 'user';

export interface UserFeatures {
  files?: boolean;
  photos?: boolean;
  videos?: boolean;
  movies?: boolean;
  tv?: boolean;
  music?: boolean;
  audiobooks?: boolean;
  requests?: boolean;
  create?: boolean;
  ai?: boolean;
  sync?: boolean;
  autoRequest?: boolean;
}

export interface User {
  id: number;
  username: string;
  displayName: string;
  email: string | null;
  role: Role;
  avatarColor: string;
  avatarUrl?: string | null;
  storageQuotaBytes: number | null; // null = unlimited
  aiMode: AiMode;
  aiModeMax?: AiMode | null;        // admin ceiling; null = no ceiling set
  twoFactorEnabled?: boolean;
  features?: UserFeatures;
  disabledAt: string | null;
  createdAt: string;
}

export type AiMode = 'local_only' | 'ask_before_send' | 'external_allowed' | 'disabled';

export interface AuthResponse {
  token: string;
  user: User;
}

export interface HouseholdInvite {
  id: string;
  displayName: string;
  email: string | null;
  role: Role;
  storageQuotaBytes: number | null;
  aiMode: AiMode;
  features: UserFeatures;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  revokedAt: string | null;
  usedByUsername: string | null;
  createdByUsername?: string | null;
  status: 'active' | 'used' | 'revoked' | 'expired';
}

export interface AppCapabilities {
  mediaLibrary: boolean;
  audiobookLibrary: boolean;
  mediaRequests: boolean;
  musicRequests: boolean;
  assistant: boolean;
  imageGeneration: boolean;
  musicGeneration: boolean;
  transcription: boolean;
  speakers?: boolean;
}

export type TranslationProvider = 'local' | 'external';
export interface TranslationPreferences {
  provider: TranslationProvider;
  languages: string[];
}
export interface TranslationCapabilities {
  localConfigured: boolean;
  localName: string;
  externalConfigured: boolean;
  externalAllowed: boolean;
  externalName: string;
}

// ---------- Files ----------
export type FileKind =
  | 'folder' | 'text' | 'markdown' | 'document' | 'spreadsheet' | 'csv'
  | 'pdf' | 'image' | 'video' | 'audio' | 'archive' | 'code' | 'other';

export interface FileEntry {
  id: string;            // opaque id (relative path encoded)
  name: string;
  path: string;          // POSIX path relative to user root, e.g. /Documents/notes.md
  parent: string;        // parent path
  kind: FileKind;
  mime: string;
  size: number;          // bytes; 0 for folders
  modifiedAt: string;    // ISO
  createdAt: string;     // ISO
  isFolder: boolean;
  starred: boolean;
  thumbUrl?: string;     // if previewable
  itemCount?: number;    // for folders
}

export interface FileListing {
  total?: number;
  offset?: number;
  limit?: number;
  path: string;
  parent: string | null;
  breadcrumbs: { name: string; path: string }[];
  entries: FileEntry[];
}

export interface StorageUsage {
  usedBytes: number;
  quotaBytes: number | null;
  fileCount: number;
  byKind: Record<string, { count: number; bytes: number }>;
}

// ---------- Media (Jellyfin-backed) ----------
export interface MediaItem {
  id: string;
  type: 'Movie' | 'Series' | 'Season' | 'Episode' | 'Video' | 'Audio' | 'MusicAlbum' | 'MusicArtist';
  name: string;
  overview?: string;
  year?: number;
  posterUrl?: string;
  backdropUrl?: string;
  thumbUrl?: string;
  runtimeTicks?: number;
  runtimeMinutes?: number;
  progressPct?: number;   // continue watching/listening
  playedPct?: number;
  positionTicks?: number;
  played?: boolean;
  seriesId?: string;
  seriesName?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  seasonId?: string;
  albumArtist?: string;
  album?: string;
  albumId?: string;
  artistId?: string;      // AlbumArtists[0].Id — album/song → artist click-through
  replayGain?: {
    trackDb?: number;
    albumDb?: number;
    trackPeak?: number;
    albumPeak?: number;
  };
  genres?: string[];
  communityRating?: number;
}

export interface StreamInfo {
  streamUrl: string;      // direct/HLS url proxied through Aerie
  hls: boolean;
  mime: string;
  posterUrl?: string;
  positionTicks?: number;
}

export type HistoryKind = 'movie' | 'episode' | 'video' | 'music' | 'audiobook' | 'podcast';
export interface HistoryEntry {
  kind: HistoryKind;
  itemId: string;
  day: string;
  title: string;
  subtitle?: string | null;
  imageUrl?: string | null;
  seconds: number;
  positionSec: number;
  durationSec: number;
  lastTs: string;
}
export interface HistoryStats {
  watchSec: number;
  musicSec: number;
  bookSec: number;
  weekSec: number;
  topItems: (Pick<HistoryEntry, 'kind' | 'itemId' | 'title' | 'subtitle' | 'imageUrl' | 'lastTs'> & { totalSec: number })[];
}

// ---------- Photos ----------
export interface NativePhoto {
  path: string;
  takenAt: string | null;
  width: number | null;
  height: number | null;
  size: number;
  camera: string | null;
  lat: number | null;
  lon: number | null;
  favorite: boolean;
  /** File mtime (ms); changes when the photo is replaced. Absent from older servers. */
  mtime?: number;
  /** Timeline: 'video' for phone videos under Photos/ (absent = photo). */
  kind?: 'video';
  /** Video length in seconds. */
  duration?: number | null;
  /** Search results: similarity score (null for person/year-only queries). */
  score?: number | null;
}

/** Content search + face grouping state for the signed-in account. */
export interface PhotoAiStatus {
  configured: boolean;
  search: boolean;
  faces: boolean;
  facesPromptDismissed: boolean;
  total: number;
  searchable: number;
  facesDone: number;
  failed: number;
  people: number;
  indexed: number;
  indexing: boolean;
  paused: boolean;
  model: string;
}

export interface PhotoPerson { id: string; name: string; hidden: boolean; faceId: number | null; faces: number; photos: number }

export interface PhotoSearchResult {
  items: NativePhoto[];
  total: number;
  nextOffset: number | null;
  parsed?: { text: string; years: number[]; personNames: string[] };
}

/** "On this day": photos from earlier years on today's date, one group per year. */
export interface PhotoMemories {
  date: string;
  /** False when the server fell back to the surrounding days. */
  exact: boolean;
  groups: { year: number; yearsAgo: number; items: NativePhoto[] }[];
}

export interface PhotoAlbum {
  id: string;
  name: string;
  description: string;
  coverPath: string | null;
  /** Changes when the cover file is replaced. Absent from older servers. */
  coverVersion?: string | null;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PhotoAlbumPerson {
  id: number;
  username: string;
  displayName: string;
  avatarColor: string;
}

export interface PhotoAlbumShare {
  id: string;
  albumId: string;
  permission: 'viewer';
  createdAt: string;
  recipient: PhotoAlbumPerson & { active: boolean };
}

export interface SharedPhotoAlbum extends PhotoAlbum {
  shareId: string;
  permission: 'viewer';
  sharedAt: string;
  owner: PhotoAlbumPerson;
}

// ---------- Audiobooks / Podcasts (Audiobookshelf-backed) ----------
export interface MusicResult {
  foreignArtistId: string;
  name: string;
  type?: string;
  disambiguation?: string;
  overview?: string;
  posterUrl?: string;
  genres?: string[];
  status: 'available' | 'requested' | 'none';
}

export interface MusicRequest {
  foreignArtistId: string;
  name: string;
  posterUrl?: string;
  status: 'requested' | 'downloading' | 'available' | 'removed' | 'stalled';
  percent: number;
  partial?: boolean;
  createdAt?: string;
}

// Creative apps (Storytold "Craft" web builds, hosted sandboxed by the server)
export interface CraftApp {
  id: string;
  name: string;
  tagline: string;
  opens: string[];
  native?: string;
  version: string;
  url: string;
}

// Audiobook requests (AudioBook Bay → Deluge → Audiobookshelf)
export interface BookResult {
  id: string;
  title: string;
  author?: string;
  narrator?: string;
  link: string;
  coverUrl?: string;
  categories: string[];
  language?: string;
  format?: string;
  bitrate?: string;
  size?: string;
  postedAt?: string;
  summary?: string;
  inLibrary?: boolean;
  source: 'feed' | 'search' | 'index';
}

/** The catalogue books of one series (or the author's other books when no series is known). */
export interface BookSeriesView {
  series?: string;
  author?: string;
  books: (BookResult & { n?: number; uploads: number })[];
  collections: BookResult[];
}

/** The background audiobook identifier's progress (admins). */
export interface LibraryCheckBook {
  key: string; name: string; score: number; heard: boolean; absItemId?: string; method?: string; evidence?: string;
  guess: { title: string; series?: string; n?: number; author?: string } | null;
}
export interface LibraryCheck {
  total: number; identified: number; byName?: number; pending: number; transcribed: number; paused: boolean;
  unsureTotal?: number; unsure: LibraryCheckBook[]; named?: LibraryCheckBook[];
}

export type AutoKind = 'movie' | 'tv' | 'artist' | 'audiobook';
/** A weekly-auto-request audiobook suggestion (a catalogue book + why it fits). */
export interface BookPick { id: string; title: string; author?: string; coverUrl?: string; why: string }
export interface BookFacet { name: string; count: number }
export interface BookBrowse {
  items: BookResult[];
  total: number;
  offset: number;
  limit: number;
  sort: 'new' | 'title' | 'author';
  categories: BookFacet[];
  languages: BookFacet[];
  catalogSize: number;
  updatedAt?: string;
  checkedAt?: string;
  /** The AudioBook Bay feed answered recently; otherwise the page shows the saved catalogue. */
  live: boolean;
}

export interface BookRequest {
  infoHash: string;
  id: string;
  title: string;
  author?: string;
  coverUrl?: string;
  size?: string;
  status: 'requested' | 'available' | 'downloading' | 'stalled';
  libraryItemId?: string;
  createdAt?: string;
}

export interface Book {
  id: string;
  libraryItemId: string;
  title: string;
  author?: string;
  narrator?: string;
  series?: string;
  coverUrl?: string;
  durationSec?: number;
  progressPct?: number;
  currentTimeSec?: number;
  numChapters?: number;
  mediaType: 'book' | 'podcast';
  addedAt?: number;
}

export interface Chapter { id: number; title: string; start: number; end: number; }

/** One downloaded podcast episode. It has its own audio file and its own place. */
export interface PodcastEpisode {
  id: string;
  title: string;
  ino: string;
  mimeType: string;
  durationSec?: number;
  /** When the episode came out (ms). */
  publishedAt?: number;
  progressPct?: number;
  currentTimeSec?: number;
}

/** A show in the list, with the episode its play button starts. */
export interface PodcastShow extends Book {
  episodeCount: number;
  episode?: PodcastEpisode;
  /** That episode is the newest one of the show. */
  episodeIsNewest?: boolean;
}

/** One series on the Audiobooks page, books in reading order ("Standalone books" last). */
export interface BookSeries {
  id: string;
  name: string;
  author?: string;
  bookCount: number;
  coverUrl?: string;
  books: (Book & { seriesNumber?: number })[];
  standalone?: boolean;
  updatedAt?: number;
}

// ---------- Documents & Spreadsheets ----------
export interface DocMeta {
  id: string;
  path: string;
  title: string;
  updatedAt: string;
  kind: 'document' | 'spreadsheet';
}

export interface DocVersion {
  id: string;
  createdAt: string;
  author: string;
  note?: string;
  sizeBytes: number;
}

// ---------- AI ----------
export interface AiJob {
  id: string;
  type: 'image' | 'transcribe' | 'ocr' | 'thumbnail' | 'summarize' | 'assistant';
  status: 'queued' | 'running' | 'done' | 'error';
  prompt?: string;
  progress?: number;      // 0..1
  createdAt: string;
  finishedAt?: string;
  resultUrls?: string[];
  error?: string;
}

export interface AiChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AiSuggestion {
  original: string;
  suggestion: string;
  action: string;
}

export interface ImageJob {
  id: string;
  key: string | null;
  prompt: string;
  count: number;
  status: 'waiting' | 'drawing' | 'done' | 'error';
  seconds: number;
  waitingFor: 'image' | 'music' | null;
  error: string | null;
}

export interface GeneratedImage {
  id: string;
  prompt: string;
  url: string;
  thumbUrl: string;
  createdAt: string;
  width: number;
  height: number;
  workflow: string;
}

// ---------- Sharing ----------
export interface Share {
  id: string;
  path: string;
  name: string;
  type: 'link' | 'user';
  permission: 'view' | 'edit';
  allowDownload: boolean;
  hasPassword: boolean;
  expiresAt: string | null;
  url: string | null;
  sharedWith?: string;
  createdAt: string;
}

export type AccountSharePermission = 'viewer' | 'editor';
export interface AccountSharePerson {
  id: number;
  username: string;
  displayName: string;
  avatarColor: string;
  active?: boolean;
}
export interface AccountShare {
  id: string;
  name: string;
  permission: AccountSharePermission;
  isFolder: boolean | null;
  sizeBytes: number | null;
  available: boolean;
  createdAt: string;
  updatedAt: string;
  owner?: AccountSharePerson;
  recipient?: AccountSharePerson;
  rootPath?: string;
}

// ---------- Admin / Monitoring ----------
export interface ServiceStatus {
  key: string;
  name: string;
  online: boolean;
  latencyMs?: number;
  detail?: string;
  url?: string;
}

export interface SystemHealth {
  cpuPct: number;
  memUsedGb: number;
  memTotalGb: number;
  gpuName?: string;
  gpuMemUsedMb?: number;
  gpuMemTotalMb?: number;
  gpuUtilPct?: number;
  storageUsedTb: number;
  storageTotalTb: number;
  uptimeSec: number;
  loadAvg: number[];
}

export interface BackupStatus {
  key: string;
  name: string;
  lastRun: string | null;
  success: boolean;
  sizeBytes?: number;
  nextRun?: string | null;
  note?: string;
}

export interface BackupConfiguration {
  retention: number;
  running?: boolean;
  lastFailure?: { at: string; error: string } | null;
  nightly: {
    enabled: boolean;
    localTime: string;
    timeZone: string;
    nextRunAt: string | null;
  };
}

export interface AuditEvent {
  id: number;
  ts: string;
  userId: number | null;
  username: string;
  action: string;
  target?: string;
  ip?: string;
  meta?: Record<string, unknown>;
}

export interface Device {
  id: string;
  name: string;
  type: 'phone' | 'desktop' | 'tablet' | 'web';
  lastSeen: string;
  backupStatus?: string;
  trusted: boolean;
  current?: boolean;
  ip?: string;
  createdAt?: string;
}

export interface Automation {
  id: string;
  name: string;
  trigger: string;
  action: string;
  enabled: boolean;
  lastRun?: string;
  runCount: number;
}

export interface Notification {
  id: string;
  ts: string;
  title: string;
  body?: string;
  level: 'info' | 'success' | 'warning' | 'error';
  read: boolean;
  link?: string;
  category?: PushCategory | null;
}

// ---------- Off-app push notifications ----------
export type PushCategory = 'requests' | 'shares' | 'jobs' | 'photos' | 'system' | 'account';
export interface PushPrefs {
  categories: Record<PushCategory, boolean>;
  quiet: { enabled: boolean; start: string; end: string };
  dailyCap: number;
  timeZone: string;
}
export interface PushDevice { id: string; kind: 'android' | 'desktop' | 'webpush'; name: string; createdAt: number; lastSeenAt: number | null }
export interface PushItem { seq: number; category: string; title: string; body: string; link: string | null; count: number; ts: number }

// ---------- Dashboard ----------
export interface DashboardData {
  storage: StorageUsage;
  recentFiles: FileEntry[];
  recentPhotos: NativePhoto[];
  continueWatching: MediaItem[];
  continueListening: Book[];
  aiJobs: AiJob[];
  generatedImages: GeneratedImage[];
  backups: BackupStatus[];
  health: SystemHealth;
  services: ServiceStatus[];
  devices: Device[];
  phoneBackup: { lastBackup: string | null; pending: number | null; status: string };
  notifications: Notification[];
}

// ---------- Universal Search ----------
export interface SearchResult {
  id: string;
  kind: string;        // 'file' | 'photo' | 'movie' | 'song' | 'book' | ...
  fileKind?: FileKind;
  title: string;
  subtitle?: string;
  snippet?: string;
  match?: 'name' | 'content' | 'name-content';
  thumbUrl?: string;
  link: string;        // in-app route
}

export interface SearchResponse {
  unavailable?: string[];
  query: string;
  groups: { kind: string; label: string; results: SearchResult[] }[];
  contentIndex?: {
    ready: boolean;
    refreshing: boolean;
    stale: boolean;
    indexedCount: number;
    skippedCount: number;
    truncatedCount: number;
    indexedChars: number;
    completedAtMs: number;
  };
}
