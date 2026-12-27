import React, { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { useAuth, toast } from '../lib/store';
import { ConfirmModal, PageLoader, EmptyState, PageHeader, Spinner } from '../components/ui';

// ---- server contract (GET /api/integrations) --------------------------------
type Source = 'app' | 'env' | 'none';
interface FieldMeta { value?: string; set: boolean; source: Source }
type Fields = Record<string, FieldMeta>;
interface TestState { running?: boolean; ok?: boolean; detail?: string }

interface FieldSpec {
  key: string;
  label: string;
  secret?: boolean;      // write-only on the server: never echoed back
  placeholder?: string;
  hint?: string;
}

interface CardDef {
  id: string;
  icon: keyof typeof Icon;
  title: string;
  subtitle: string;
  service?: string;      // POST /api/integrations/test/:service
  note?: string;         // helper text shown above the fields
  specs: FieldSpec[];
  advanced?: FieldSpec[];
  wide?: boolean;        // span both grid columns
}

const GROUPS: { title: string; cards: CardDef[] }[] = [
  { title: 'Media', cards: [
    { id: 'jellyfin', icon: 'Movie', title: 'Jellyfin', subtitle: 'Movies, TV shows, music and videos.', service: 'jellyfin',
      specs: [
        { key: 'JELLYFIN_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:8096' },
        { key: 'JELLYFIN_API_KEY', label: 'API key', secret: true },
      ] },
    { id: 'abs', icon: 'Book', title: 'Audiobookshelf', subtitle: 'Audiobooks and podcasts.', service: 'abs',
      specs: [
        { key: 'ABS_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:13378' },
        { key: 'ABS_API_KEY', label: 'API key', secret: true },
      ] },
  ] },
  { title: 'Requests', cards: [
    { id: 'jellyseerr', icon: 'Plus', title: 'Jellyseerr', subtitle: 'Movie & TV show requests.', service: 'jellyseerr',
      specs: [
        { key: 'JELLYSEERR_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:5055' },
        { key: 'JELLYSEERR_API_KEY', label: 'API key', secret: true },
      ] },
    { id: 'lidarr', icon: 'Music', title: 'Lidarr', subtitle: 'Music requests.', service: 'lidarr',
      specs: [
        { key: 'LIDARR_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:8686' },
        { key: 'LIDARR_API_KEY', label: 'API key', secret: true },
      ] },
    { id: 'bookarr', icon: 'Book', title: 'Audiobook requests', subtitle: 'AudioBook Bay discovery, downloads via bookarr → Deluge.', service: 'bookarr',
      note: 'Finished downloads land in the Audiobookshelf library through the bookarr Deluge label.',
      specs: [
        { key: 'BOOKARR_URL', label: 'bookarr URL', placeholder: 'http://192.168.0.10:8000', hint: 'Leave empty to allow browsing only.' },
      ],
      advanced: [
        { key: 'ABB_URL', label: 'AudioBook Bay address', placeholder: 'https://audiobookbay.lu' },
        { key: 'SEEKER_URL', label: 'Search index API', placeholder: 'http://192.168.0.10:8010' },
        { key: 'BOOKARR_LABEL', label: 'Deluge label', placeholder: 'bookarr' },
        { key: 'ABB_PROXY_URL', label: 'VPN proxy (fallback)', placeholder: 'http://192.168.0.10:8118', hint: 'Used only when AudioBook Bay cannot be reached directly, e.g. the Deluge VPN container\'s Privoxy.' },
      ] },
  ] },
  { title: 'AI', cards: [
    { id: 'deepseek', icon: 'Sparkles', title: 'DeepSeek', subtitle: 'Cloud LLM for chat, agents and document actions.', service: 'deepseek',
      specs: [
        { key: 'DEEPSEEK_URL', label: 'API URL', placeholder: 'https://api.deepseek.com/v1' },
        { key: 'DEEPSEEK_API_KEY', label: 'API key', secret: true, placeholder: 'sk-…' },
        { key: 'DEEPSEEK_MODEL', label: 'Model', placeholder: 'deepseek-chat' },
      ] },
    { id: 'ollama', icon: 'Cpu', title: 'Ollama', subtitle: 'Local LLM on your own hardware.', service: 'ollama',
      specs: [
        { key: 'OLLAMA_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:11434' },
        { key: 'OLLAMA_MODEL', label: 'Model', placeholder: 'llama3.1:8b' },
      ] },
    { id: 'comfyui', icon: 'Image', title: 'ComfyUI images', subtitle: 'AI image generation and editing.', service: 'comfyui',
      specs: [{ key: 'SD_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:8188' }] },
    { id: 'acestep', icon: 'Music', title: 'AI music (YuE2)', subtitle: 'AI music generation.', service: 'acestep',
      specs: [{ key: 'ACESTEP_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:8001' }] },
    { id: 'whisper', icon: 'Volume', title: 'Whisper voice', subtitle: 'Speech-to-text for dictation and voice commands.', service: 'whisper',
      specs: [{ key: 'WHISPER_URL', label: 'Server URL (Wyoming)', placeholder: 'http://192.168.0.10:10300' }] },
    { id: 'ml', icon: 'Photos', title: 'Photos search & faces', subtitle: 'Self-hosted ML for "beach", "hond", "birthday cake" and People.', service: 'ml',
      note: 'An Immich machine-learning server (deploy/aerie-ml.sh). It has no login of its own: publish it on your LAN only, never through the reverse proxy.',
      specs: [{ key: 'ML_URL', label: 'Server URL', placeholder: 'http://192.168.0.10:3003' }],
      advanced: [{ key: 'ML_CLIP_MODEL', label: 'Search model', placeholder: 'ViT-B-16-SigLIP2__webli', hint: 'Changing it re-indexes every photo.' }] },
  ] },
  { title: 'Alerts', cards: [
    { id: 'ntfy', icon: 'Bell', title: 'Push alerts (ntfy)', subtitle: 'Admin alerts on your phone, outside the app.', service: 'ntfy',
      note: 'Service-down, storage, CPU/memory and backup-failure alerts are also pushed to this ntfy topic. Leave empty to keep alerts in-app only. "Test" sends one real push.',
      specs: [
        { key: 'NTFY_URL', label: 'ntfy server', placeholder: 'https://ntfy.sh' },
        { key: 'NTFY_TOPIC', label: 'Topic', placeholder: 'aerie-alerts-7f3k', hint: 'Letters, digits, - and _ only. On ntfy.sh pick a hard-to-guess name.' },
        { key: 'NTFY_TOKEN', label: 'Access token (optional)', secret: true, placeholder: 'tk_…', hint: 'Only needed for protected topics.' },
      ] },
  ] },
  { title: 'Server addresses', cards: [
    { id: 'server', icon: 'Wifi', title: 'Server addresses', subtitle: 'How apps and devices reach this server.', wide: true,
      note: 'The mobile/desktop apps learn both addresses from the server and switch automatically when one becomes unreachable.',
      specs: [
        { key: 'PUBLIC_URL', label: 'Public HTTPS address', placeholder: 'https://cloud.example.com' },
        { key: 'LAN_URL', label: 'LAN address', placeholder: 'http://192.168.0.10:8200', hint: 'e.g. http://192.168.0.10:8200' },
      ],
      advanced: [
        { key: 'CAST_SUBNET', label: 'Cast network address', placeholder: '192.168.0.0', hint: 'An IPv4 address whose /24 network is scanned for Chromecast devices (no CIDR suffix).' },
        { key: 'SERVER_HOST', label: 'LAN host fallback', placeholder: '192.168.0.10', hint: 'LAN IPv4 used to derive the Cast /24 only when Cast network and Jellyfin URL are blank.' },
      ] },
  ] },
];

const ALL_CARDS = GROUPS.flatMap(g => g.cards);
const specsOf = (c: CardDef) => [...c.specs, ...(c.advanced || [])];
const cardOf = (key: string) => ALL_CARDS.find(c => specsOf(c).some(s => s.key === key));

// What to type instead, for a value the server refused.
function invalidHelp(key: string): string {
  const card = cardOf(key);
  const spec = card && specsOf(card).find(s => s.key === key);
  const rule = key === 'NTFY_TOPIC' ? 'Use only letters, digits, - and _ (64 at most).'
    : key === 'CAST_SUBNET' ? 'Enter an address like 192.168.0.0, without anything behind it.'
    : /_URL$/.test(key) ? 'Start with http:// or https://, without a user name or password in it.'
    : spec?.secret ? 'It contains a space or a special character. Copy the key again.'
    : 'It is too long or contains a line break.';
  return `${spec?.label || key}: ${rule}`;
}

// Everything the field/card components need, wired up once in the root.
interface Ctx {
  fields: Fields;
  draft: Record<string, string>;
  stage: (key: string, value: string) => void;
  isDirty: (spec: FieldSpec) => boolean;
  clearField: (spec: FieldSpec) => void;
  clearing: string | null;
  saveCard: (id: string, specs: FieldSpec[]) => void;
  saving: string | null;
  runTest: (service: string) => void;
  tests: Record<string, TestState>;
}

function SourceBadge({ meta }: { meta?: FieldMeta }) {
  if (!meta?.set || meta.source === 'none') return null;
  return (
    <span className={cx('text-[10px] px-1.5 py-0.5 rounded-md font-medium whitespace-nowrap',
      meta.source === 'app' ? 'bg-brand-500/10 text-brand-400' : 'bg-white/[0.06] text-slate-400')}>
      {meta.source === 'app' ? 'set in app' : 'set on server'}
    </span>
  );
}

// Reset an app-set value back to the env fallback (PUT empty string).
function ClearBtn({ ctx, spec }: { ctx: Ctx; spec: FieldSpec }) {
  return (
    <button type="button" aria-label={`Clear ${spec.label}`}
      className="ml-auto -my-2.5 -mr-2 px-2 py-2.5 text-xs text-slate-400 hover:text-accent-red transition-colors inline-flex items-center gap-1"
      onClick={() => ctx.clearField(spec)} disabled={ctx.clearing === spec.key}
      title="Remove the value saved here; the server's own setting (if any) applies again">
      {ctx.clearing === spec.key ? <Spinner size={11} /> : <Icon.Close size={11} />} Clear
    </button>
  );
}

function FieldRow({ ctx, spec }: { ctx: Ctx; spec: FieldSpec }) {
  const meta = ctx.fields[spec.key];
  // Secrets are never echoed back: the input starts empty and a placeholder
  // signals that a value is already saved. Non-secrets prefill from the server.
  const value = ctx.draft[spec.key] ?? (spec.secret ? '' : meta?.value ?? '');
  return (
    <div>
      <div className="flex items-center gap-2 mb-1.5">
        <label htmlFor={`int-${spec.key}`} className="text-sm font-medium text-slate-300">{spec.label}</label>
        <SourceBadge meta={meta} />
        {meta?.source === 'app' && <ClearBtn ctx={ctx} spec={spec} />}
      </div>
      <input
        id={`int-${spec.key}`}
        className="input"
        type={spec.secret ? 'password' : 'text'}
        value={value}
        onChange={e => ctx.stage(spec.key, e.target.value)}
        placeholder={spec.secret ? (meta?.set ? '••••••••  (saved)' : spec.placeholder || '') : spec.placeholder}
        autoComplete={spec.secret ? 'new-password' : 'off'}
        spellCheck={false}
        autoCapitalize="none"
        inputMode={/_URL$/.test(spec.key) ? 'url' : undefined}
      />
      {spec.hint && <p className="text-xs text-slate-500 mt-1.5">{spec.hint}</p>}
    </div>
  );
}

function CardHeader({ def }: { def: CardDef }) {
  const Ic = Icon[def.icon];
  return (
    <div className="px-5 pt-4 pb-3.5 border-b border-white/[0.05] flex items-center gap-3">
      <div className="w-9 h-9 rounded-xl grid place-items-center bg-white/[0.04] text-slate-300 shrink-0">
        <Ic size={18} />
      </div>
      <div className="min-w-0">
        <p className="font-semibold text-white leading-snug">{def.title}</p>
        <p className="text-xs muted truncate">{def.subtitle}</p>
      </div>
    </div>
  );
}

function CardFooter({ ctx, def, allSpecs }: { ctx: Ctx; def: CardDef; allSpecs: FieldSpec[] }) {
  const t = def.service ? ctx.tests[def.service] : undefined;
  const dirty = allSpecs.some(ctx.isDirty);
  return (
    <div className="mt-auto px-5 py-3.5 border-t border-white/[0.05] bg-white/[0.015] flex items-center gap-3">
      {def.service && (
        <button type="button" className="btn-secondary !py-1.5 !px-3 text-xs" onClick={() => ctx.runTest(def.service!)}
          disabled={t?.running || dirty || ctx.saving === def.id} title="Check the connection with the saved values">
          {t?.running ? <Spinner size={13} /> : <Icon.Bolt size={13} />}<span className="ml-1">Test</span>
        </button>
      )}
      {dirty && def.service && <span className="text-xs text-slate-400">Save first, then test</span>}
      {!dirty && t && !t.running && t.detail !== undefined && (
        <span role="status" className={cx('text-xs flex items-center gap-1 min-w-0', t.ok ? 'text-accent-green' : 'text-accent-red')}>
          {t.ok ? <Icon.Check size={14} className="shrink-0" /> : <Icon.Close size={14} className="shrink-0" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">{t.detail}</span>
        </span>
      )}
      <div className="flex-1" />
      <button type="submit" className="btn-primary !py-1.5 !px-3.5 text-xs"
        disabled={!dirty || ctx.saving === def.id}>
        {ctx.saving === def.id && <Spinner size={13} />}<span className={ctx.saving === def.id ? 'ml-1' : ''}>Save</span>
      </button>
    </div>
  );
}

function Card({ ctx, def }: { ctx: Ctx; def: CardDef }) {
  const allSpecs = specsOf(def);
  return (
    <form className={cx('card !p-0 overflow-hidden flex flex-col', def.wide && 'md:col-span-2')} autoComplete="off" noValidate
      onSubmit={e => { e.preventDefault(); if (ctx.saving !== def.id) ctx.saveCard(def.id, allSpecs); }}>
      <CardHeader def={def} />
      <div className="p-5 space-y-4">
        {def.note && <p className="text-xs text-slate-400 leading-relaxed -mt-1">{def.note}</p>}
        <div className={cx(def.wide ? 'grid sm:grid-cols-2 gap-4' : 'space-y-4')}>
          {def.specs.map(s => <FieldRow key={s.key} ctx={ctx} spec={s} />)}
        </div>
        {def.advanced && (
          <>
            <p className="text-xs font-semibold text-slate-500 pt-1">Advanced</p>
            <div className={cx(def.wide ? 'grid sm:grid-cols-2 gap-4' : 'space-y-4')}>
              {def.advanced.map(s => <FieldRow key={s.key} ctx={ctx} spec={s} />)}
            </div>
          </>
        )}
      </div>
      <CardFooter ctx={ctx} def={def} allSpecs={allSpecs} />
    </form>
  );
}

export default function Integrations() {
  const { user } = useAuth();
  const isAdmin = !!user && user.role === 'admin';

  const [fields, setFields] = useState<Fields | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [loadFailed, setLoadFailed] = useState(false);
  const [askClear, setAskClear] = useState<FieldSpec | null>(null);
  const testRun = useRef<Record<string, number>>({});

  // A failed load must not look like "nothing is set up": the page says so, and
  // after a save the values that were already on screen stay.
  const load = () => {
    setLoadFailed(false);
    return api.integrations.get().then(r => setFields(r.fields)).catch(() => setLoadFailed(true));
  };

  useEffect(() => { if (isAdmin) load(); }, [isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!isAdmin) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Integrations" subtitle="Connect your own services" icon={<NavIcon.Link size={26} />} />
        <div className="mt-10">
          <EmptyState icon={<Icon.Shield size={30} />} title="Admins only"
            subtitle="You don't have permission to manage integrations. Ask an administrator if you need access." />
        </div>
      </div>
    );
  }

  if (!fields && loadFailed) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Integrations" subtitle="Connect your own services" icon={<NavIcon.Link size={26} />} />
        <EmptyState icon={<Icon.Cloud size={30} />} title="Could not load the settings"
          subtitle="Nothing has changed on the server. Check your connection and try again."
          action={<button className="btn-secondary" onClick={() => void load()}><Icon.Refresh size={15} /> Retry</button>} />
      </div>
    );
  }
  if (!fields) return <PageLoader />;

  const serverVal = (k: string) => fields[k]?.value ?? '';
  // A test result belongs to the values it was run with; one still on its way is ignored too.
  const forgetTest = (service?: string) => {
    if (!service) return;
    testRun.current[service] = (testRun.current[service] || 0) + 1;
    setTests(t => { const n = { ...t }; delete n[service]; return n; });
  };
  const stage = (k: string, v: string) => {
    setDraft(d => ({ ...d, [k]: v }));
    forgetTest(cardOf(k)?.service);
  };
  // Drop only what was saved: something typed while the save was running stays.
  // A cleared value is gone at once; the reload brings back the server's own setting.
  const settle = (saved: Record<string, string>) => {
    setFields(f => {
      const n = { ...f };
      for (const [k, v] of Object.entries(saved)) n[k] = { ...(n[k]?.value !== undefined ? { value: v } : {}), set: !!v, source: v ? 'app' : 'none' };
      return n;
    });
    setDraft(d => { const n = { ...d }; for (const k of Object.keys(saved)) if ((n[k] ?? '').trim() === saved[k]) delete n[k]; return n; });
  };
  // Secrets are only "dirty" once the user typed something (empty = unchanged;
  // clearing goes through the explicit Clear button). Non-secrets compare
  // against the server value so retyping the same thing isn't a change.
  const isDirty = (spec: FieldSpec) => {
    if (!(spec.key in draft)) return false;
    const typed = draft[spec.key].trim();
    if (spec.secret) return typed !== '';
    // Saving '' only removes an in-app value; emptying a field that shows the
    // server-env value (or nothing) would save nothing, so it is not a change.
    if (typed === '') return fields[spec.key]?.source === 'app';
    return typed !== serverVal(spec.key).trim();
  };

  async function saveCard(id: string, specs: FieldSpec[]) {
    const changes: Record<string, string> = {};
    for (const s of specs) if (isDirty(s)) changes[s.key] = draft[s.key].trim();
    if (Object.keys(changes).length === 0) return;
    setSaving(id);
    try {
      await api.integrations.save(changes);
      settle(changes);
      await load();
      const card = ALL_CARDS.find(c => c.id === id);
      forgetTest(card?.service);
      toast(`${card?.title || 'Settings'} saved`, 'success');
      // Say at once whether it works. Not for ntfy: its test sends a real push.
      if (card?.service && card.service !== 'ntfy' && Object.values(changes).some(Boolean)) void runTest(card.service);
    } catch (e: any) {
      const msg = String(e?.message || '');
      const m = msg.match(/^invalid_value:(\w+)$/);
      toast('Save failed', 'error', m
        ? invalidHelp(m[1])
        : 'Your changes are still here. Please try again.');
    } finally { setSaving(null); }
  }

  async function clearField(key: string) {
    setClearing(key);
    try {
      await api.integrations.save({ [key]: '' });
      settle({ [key]: '' });
      setDraft(d => { const n = { ...d }; delete n[key]; return n; });
      await load();
      forgetTest(cardOf(key)?.service);
      toast('Value cleared', 'success');
    } catch {
      toast('Could not clear the value', 'error', 'Please try again.');
    } finally { setClearing(null); }
  }

  async function runTest(service: string) {
    const run = testRun.current[service] = (testRun.current[service] || 0) + 1;
    setTests(t => ({ ...t, [service]: { running: true } }));
    let result: TestState;
    try {
      const r = await api.integrations.test(service);
      result = { ok: r.ok, detail: r.detail };
    } catch {
      result = { ok: false, detail: 'The test could not be run. Try again' };
    }
    if (testRun.current[service] === run) setTests(t => ({ ...t, [service]: result }));
  }

  const ctx: Ctx = { fields, draft, stage, isDirty, clearField: spec => spec.secret ? setAskClear(spec) : void clearField(spec.key), clearing, saveCard, saving, runTest, tests };

  return (
    <div className="animate-fade-in">
      <PageHeader title="Integrations"
        subtitle="Connect your own services — every integration is optional."
        icon={<NavIcon.Link size={26} />} />

      <div className="glass rounded-2xl px-5 py-4 mb-6 flex items-start gap-3 border border-white/[0.06]">
        <div className="w-9 h-9 rounded-xl grid place-items-center bg-brand-500/15 text-brand-300 shrink-0">
          <Icon.Info size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-white">What you save here works right away and is used instead of the server's own settings.</p>
          <p className="text-xs text-slate-400 mt-0.5 leading-relaxed">
            Clear a field to use the server's own setting again. A saved key is never shown again.
            Test checks the connection with the saved values.
          </p>
        </div>
      </div>

      {GROUPS.map(g => (
        <section key={g.title} className="mb-8">
          <h2 className="section-title mb-3">{g.title}</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {g.cards.map(def => <Card key={def.id} ctx={ctx} def={def} />)}
          </div>
        </section>
      ))}
      <ConfirmModal open={!!askClear} onClose={() => setAskClear(null)} danger confirmLabel="Clear"
        onConfirm={() => { if (askClear) void clearField(askClear.key); }}
        title={`Clear the ${cardOf(askClear?.key || '')?.title || ''} key?`}
        message="Aerie cannot show it again. To use it later you have to enter it again." />
    </div>
  );
}
