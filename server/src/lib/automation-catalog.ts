// The only automations shown by Aerie are scheduler tasks that have a real
// executor. Stable IDs let upgrades refresh labels/schedules without ever
// resetting genuine enabled state or run history.
import { localScheduleTime } from './backup-schedule.js';

export const BUILT_IN_AUTOMATIONS = [
  {
    id: 'health-alerts',
    name: 'Service and resource health alerts',
    trigger: 'Every 5 minutes',
    action: 'Check services, storage, CPU and memory; tell administrators when something breaks or recovers',
    defaultEnabled: true,
  },
  {
    id: 'nightly-recovery-bundle',
    name: 'Nightly recovery bundle',
    trigger: `Nightly at ${localScheduleTime()} server time`,
    action: 'Make a full backup, check it, then remove the oldest ones',
    defaultEnabled: true,
  },
  {
    id: 'auto-request-sweep',
    name: 'Automatic media-request sweep',
    trigger: 'After startup, then every 6 hours',
    action: 'Request what each member will like: per week up to 3 movies, 1 series, 3 music artists and 5 audiobooks',
    defaultEnabled: true,
  },
  {
    id: 'audiobook-catalog-sync',
    name: 'Audiobook catalogue sync',
    trigger: 'After startup, then about every hour',
    action: "Add new AudioBook Bay listings to Aerie's own catalogue, a few at a time; refresh the search index once a day",
    defaultEnabled: true,
  },
  {
    id: 'audiobook-identify',
    name: 'Audiobook library identification',
    trigger: 'After startup, then every 5 minutes',
    action: "Identify each audiobook on the share in Audible's catalogue (title, author, series number, runtime; the first 5 minutes transcribed by Whisper when unsure) so owned books show as In library",
    defaultEnabled: true,
  },
  {
    id: 'time-machine-scheduler',
    name: 'Time Machine snapshot scheduler',
    trigger: 'After startup, then every 30 minutes',
    action: 'Make a snapshot for each account that is due, then remove its oldest ones',
    defaultEnabled: true,
  },
  {
    id: 'request-ready-alerts',
    name: 'Request ready notifications',
    trigger: 'After startup, then every 15 minutes',
    action: 'Tell each member once when a movie, series, artist or audiobook they requested is in the library',
    defaultEnabled: true,
  },
] as const;

export type BuiltInAutomationId = typeof BUILT_IN_AUTOMATIONS[number]['id'];

export const BUILT_IN_AUTOMATION_IDS = BUILT_IN_AUTOMATIONS.map(item => item.id) as BuiltInAutomationId[];

export function isBuiltInAutomationId(value: string): value is BuiltInAutomationId {
  return (BUILT_IN_AUTOMATION_IDS as string[]).includes(value);
}

// Existing releases seeded six decorative rules with invented run counts and
// allowed arbitrary rules that had no dispatcher. Remove those rows once, then
// upsert the executable catalog. ON CONFLICT deliberately updates metadata only:
// enabled, last_run and run_count remain genuine across every future restart.
export function reconcileAutomationCatalog(database: any): void {
  const upsert = database.prepare(`INSERT INTO automations
    (id,name,trigger,action,enabled,last_run,run_count) VALUES (?,?,?,?,?,NULL,0)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, trigger=excluded.trigger, action=excluded.action`);
  const removeUnsupported = database.prepare(
    `DELETE FROM automations WHERE id NOT IN (${BUILT_IN_AUTOMATION_IDS.map(() => '?').join(',')})`,
  );
  const operation = database.transaction(() => {
    removeUnsupported.run(...BUILT_IN_AUTOMATION_IDS);
    for (const item of BUILT_IN_AUTOMATIONS) {
      upsert.run(item.id, item.name, item.trigger, item.action, item.defaultEnabled ? 1 : 0);
    }
  });
  operation();
}
