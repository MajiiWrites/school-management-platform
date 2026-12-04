import { useCallback, useEffect, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, clearApiCache, ApiClientError } from '../lib/api';
import type {
  AcademicSession,
  AuditLog,
  ClassItem,
  Holiday,
  JobStatus,
  PageResult,
  SchoolSettings,
  SenderNumberSettings,
  Student,
} from '../lib/types';
import { displayClass, fmtDate, fmtDateTime } from '../lib/utils';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, inputCls, Spinner, Tabs, useToast } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';
import Tooltip from '../components/Tooltip';

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : 'Couldn’t load or save settings.';
}

export default function SettingsPage() {
  const [tab, setTab] = useState('school');
  const goTab = (key: string) => {
    setTab(key);
    document.getElementById('settings-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const goCard = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Settings</h1>
        <p className="text-sm text-slate-500">School settings, holidays, sessions, promotion and audit log. Admin only.</p>
      </div>

      {/* Section index (2026-12-04, item 7): every setting lives in ONE
          place — this index links to the page or tab that owns it instead
          of duplicating the logic here. */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <SectionCard title="School profile" line="Name, logo, address, phone, academic session.">
          <SectionLink label="School & SMS" onClick={() => goTab('school')} />
          <SectionLink label="Sessions & promotion" onClick={() => goTab('sessions')} />
        </SectionCard>
        <SectionCard title="Classes & teachers" line="Classes, sections and class-teacher assignment.">
          <SectionLink label="Classes" to="/classes" />
          <SectionLink label="Teachers" to="/teachers" />
        </SectionCard>
        <SectionCard title="Attendance" line="Class code, teacher attendance, and the lock that resets at 12:00 AM Pakistan time.">
          <SectionLink label="Classes" to="/classes" />
          <SectionLink label="School & SMS" onClick={() => goTab('school')} />
        </SectionCard>
        <SectionCard title="Fees" line="Fee structures, discounts and fee reminders.">
          <SectionLink label="Fees" to="/fees" />
          <SectionLink label="School & SMS" onClick={() => goTab('school')} />
        </SectionCard>
        <SectionCard title="Scholarship policy" line="Top students per group and the default percentage.">
          <SectionLink label="Edit policy" onClick={() => goCard('scholarship-policy')} />
          <SectionLink label="Scholarships" to="/fees" />
        </SectionCard>
        <SectionCard title="SMS" line="Connected SIM, templates and approval.">
          <SectionLink label="School & SMS" onClick={() => goTab('school')} />
          <SectionLink label="Messages" to="/messages" />
        </SectionCard>
        <SectionCard title="Results" line="Exam types, grading scales and pass marks.">
          <SectionLink label="Exams" to="/exams" />
        </SectionCard>
        <SectionCard title="AI / Poster" line="Gemini status and posters.">
          <SectionLink label="AI status" onClick={() => goCard('ai-poster')} />
          <SectionLink label="Posters" to="/posters" />
        </SectionCard>
        <SectionCard title="Users & roles" line="Clerk logins and permissions.">
          <SectionLink label="Clerk logins" onClick={() => goTab('users')} />
          <SectionLink label="Security & roles" to="/security" />
        </SectionCard>
        <SectionCard title="Notifications" line="Notification centre.">
          <SectionLink label="Notifications" to="/notifications" />
        </SectionCard>
        <SectionCard title="Data" line="Backup, export and recycle bin.">
          <SectionLink label="Recycle bin" to="/recycle-bin" />
          <SectionLink label="Security & export" to="/security" />
        </SectionCard>
        <SectionCard title="Account" line="Language and sign-out. Email and password can't be changed here yet.">
          <SectionLink label="My profile" to="/admin" />
          <SectionLink label="School & SMS" onClick={() => goTab('school')} />
        </SectionCard>
      </div>

      <ScholarshipPolicyCard />
      <AiPosterCard />

      <div id="settings-tabs">
        <Tabs
          tabs={[
            { key: 'school', label: 'School & SMS' },
            { key: 'holidays', label: 'Holidays' },
            { key: 'sessions', label: 'Sessions & promotion' },
            { key: 'users', label: 'Clerk logins' },
            { key: 'jobs', label: 'Scheduled jobs' },
            { key: 'audit', label: 'Audit log' },
          ]}
          active={tab}
          onChange={setTab}
        />
      </div>
      {tab === 'school' && <SchoolSettingsTab />}
      {tab === 'holidays' && <HolidaysTab />}
      {tab === 'sessions' && <SessionsTab />}
      {tab === 'users' && <UsersTab />}
      {tab === 'jobs' && <JobsTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  );
}

function SectionCard({ title, line, children }: { title: string; line: string; children: ReactNode }) {
  return (
    <Card className="p-4">
      <h2 className="font-semibold text-slate-900">{title}</h2>
      <p className="mt-1 text-sm text-slate-500">{line}</p>
      <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1">{children}</p>
    </Card>
  );
}

function SectionLink({ label, to, onClick }: { label: string; to?: string; onClick?: () => void }) {
  const cls = 'text-sm font-medium text-brand-700 hover:underline';
  if (to) {
    return (
      <Link className={cls} to={to}>
        {label} →
      </Link>
    );
  }
  return (
    <button type="button" className={cls} onClick={onClick}>
      {label} →
    </button>
  );
}

/* ---------- Scholarship policy (2026-12-04, item 4/7e) ---------- */

/** The auto-list policy for Fees > Scholarships: the only genuinely new
 * settings in this round. Stored as settings keys (PATCH /settings);
 * changing the default does not change existing awards. */
function ScholarshipPolicyCard() {
  const { push } = useToast();
  const [s, setS] = useState<SchoolSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api<SchoolSettings>('/settings')
      .then(setS)
      .catch((e) => setError(errText(e)));
  }, []);

  const save = async () => {
    if (!s) return;
    setBusy(true);
    try {
      const updated = await api<SchoolSettings>('/settings', {
        method: 'PATCH',
        body: {
          scholarship_enabled: s.scholarship_enabled ?? true,
          scholarship_top_n_3_5: s.scholarship_top_n_3_5 ?? 3,
          scholarship_top_n_6_10: s.scholarship_top_n_6_10 ?? 3,
          scholarship_default_pct: s.scholarship_default_pct ?? 50,
          scholarship_pct_1: s.scholarship_pct_1 ?? s.scholarship_default_pct ?? 50,
          scholarship_pct_2: s.scholarship_pct_2 ?? s.scholarship_default_pct ?? 50,
          scholarship_pct_3: s.scholarship_pct_3 ?? s.scholarship_default_pct ?? 50,
        },
      });
      setS(updated);
      push('success', 'Scholarship policy saved.');
    } catch (e) {
      push('error', errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-4">
      <div id="scholarship-policy">
        <h2 className="font-semibold text-slate-900">Scholarship policy</h2>
        <p className="mt-1 text-sm text-slate-500">
          After mid-term or annual results are saved, the top students are listed as proposals under Fees &gt; Scholarships — nothing is awarded until you confirm it there. Each position has its own default percentage, still editable per student.
        </p>
      </div>
      {error && <ErrorBanner message={error} />}
      {s && (
        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={s.scholarship_enabled ?? true} onChange={(e) => setS({ ...s, scholarship_enabled: e.target.checked })} />
            Auto-list top students
          </label>
          <Field label="Top students, classes 3–5">
            <input
              className={inputCls}
              type="number"
              min={1}
              max={10}
              value={s.scholarship_top_n_3_5 ?? 3}
              onChange={(e) => setS({ ...s, scholarship_top_n_3_5: Number(e.target.value) })}
            />
          </Field>
          <Field label="Top students, classes 6–10">
            <input
              className={inputCls}
              type="number"
              min={1}
              max={10}
              value={s.scholarship_top_n_6_10 ?? 3}
              onChange={(e) => setS({ ...s, scholarship_top_n_6_10: Number(e.target.value) })}
            />
          </Field>
          <Field label="Default percent">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={100}
              value={s.scholarship_default_pct ?? 50}
              onChange={(e) => setS({ ...s, scholarship_default_pct: Number(e.target.value) })}
            />
          </Field>
          <Field label="1st place percent">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={100}
              value={s.scholarship_pct_1 ?? s.scholarship_default_pct ?? 50}
              onChange={(e) => setS({ ...s, scholarship_pct_1: Number(e.target.value) })}
            />
          </Field>
          <Field label="2nd place percent">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={100}
              value={s.scholarship_pct_2 ?? s.scholarship_default_pct ?? 50}
              onChange={(e) => setS({ ...s, scholarship_pct_2: Number(e.target.value) })}
            />
          </Field>
          <Field label="3rd place percent">
            <input
              className={inputCls}
              type="number"
              min={0}
              max={100}
              value={s.scholarship_pct_3 ?? s.scholarship_default_pct ?? 50}
              onChange={(e) => setS({ ...s, scholarship_pct_3: Number(e.target.value) })}
            />
          </Field>
        </div>
      )}
      <div className="mt-4">
        <Button onClick={() => void save()} disabled={busy || !s}>
          {busy ? 'Saving…' : 'Save policy'}
        </Button>
      </div>
    </Card>
  );
}

/* ---------- AI / Poster status (2026-12-04, item 5/7h) ---------- */

/** Gemini status ONLY: the key lives in the server settings (Render env)
 * and is never stored in the app, never shown, and never accepted as
 * input here. `gemini_configured` is a derived boolean on GET /settings. */
function AiPosterCard() {
  const [s, setS] = useState<SchoolSettings | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<SchoolSettings>('/settings')
      .then(setS)
      .catch((e) => setError(errText(e)));
  }, []);

  const configured = s?.gemini_configured === true;
  return (
    <Card className="p-4">
      <div id="ai-poster">
        <h2 className="font-semibold text-slate-900">AI / Poster</h2>
        <p className="mt-1 text-sm text-slate-500">
          Posters are made on this site. AI polish needs the Gemini key, which is set in the server settings — it is never stored in the app and never shown here.
        </p>
      </div>
      {error && <ErrorBanner message={error} />}
      <p className="mt-3 flex items-center gap-2 text-sm">
        Gemini key:{' '}
        {s === null ? (
          <span className="text-slate-500">Checking…</span>
        ) : configured ? (
          <Badge tone="green">Connected</Badge>
        ) : (
          <Badge tone="amber">Not connected</Badge>
        )}
      </p>
      {!configured && s !== null && (
        <p className="mt-1 text-sm text-slate-500">
          Add GEMINI_API_KEY in the server settings (Render). Posters still work without it — only AI polish needs the key.
        </p>
      )}
      <p className="mt-3">
        <Link className="text-sm font-medium text-brand-700 hover:underline" to="/posters">
          Open posters →
        </Link>
      </p>
    </Card>
  );
}

/* ---------- School & SMS settings ---------- */

function SchoolSettingsTab() {
  const [s, setS] = useState<SchoolSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const { push, view } = useToast();

  useEffect(() => {
    api<SchoolSettings>('/settings')
      .then(setS)
      .catch(() => setError('Couldn’t load settings.'))
      .finally(() => setLoading(false));
  }, []);

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!s) return;
    setConfirming(true);
  };

  const doSave = async () => {
    if (!s) return;
    setConfirming(false);
    setBusy(true);
    try {
      // Registration details are read-only: strip them from the PATCH
      // body so the backend never receives them as an edit attempt.
      // Also strip derived/read-only keys the GET response carries
      // (gemini_configured, archived_session_ids): the backend
      // tolerates them since 2026-12-04, but they are never edits.
      const { tehsil: _tehsil, district: _district, province: _province, category: _category, org_type: _orgType, admin_name: _adminName, admin_phone_masked: _masked, gemini_configured: _gemini, archived_session_ids: _archived, ...editable } = s;
      await api('/settings', { method: 'PATCH', body: editable });
      // Round 5 (F2): the language + session settings are cached per
      // session — a save must invalidate that cache or the new values
      // would not apply until the 5-minute cache expired.
      clearApiCache();
      push('success', 'Settings saved.');
    } catch (err) {
      push('error', errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Spinner label="Loading settings…" />;
  if (!s) return <ErrorBanner message={error || 'Settings unavailable.'} />;

  return (
    <>
    <Card className="max-w-2xl p-5">
      {error && <ErrorBanner message={error} />}
      <form onSubmit={save} className="space-y-4" autoComplete="off">
        <Field label="Teacher reminder time" tooltip="Classes with no attendance by this time get a reminder. Never on Sundays or holidays.">
          <input className={inputCls} type="time" value={s.teacher_reminder_time} onChange={(e) => setS({ ...s, teacher_reminder_time: e.target.value })} autoComplete="off" />
        </Field>
        <Field label="SMS provider">
          <select className={inputCls} value={s.sms_provider} onChange={(e) => setS({ ...s, sms_provider: e.target.value as 'sim' | 'gateway' })}>
            <option value="sim">Admin SIM (Android companion app)</option>
            <option value="gateway">SMS gateway (Twilio / local provider)</option>
          </select>
        </Field>
        <Field label="Teacher attendance mode">
          <select className={inputCls} value={s.teacher_attendance_mode} onChange={(e) => setS({ ...s, teacher_attendance_mode: e.target.value as 'admin' | 'link' })}>
            <option value="link">Teacher link (teacher marks via link)</option>
            <option value="admin">Admin marks teacher attendance</option>
          </select>
        </Field>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={s.fee_auto_send} onChange={(e) => setS({ ...s, fee_auto_send: e.target.checked })} />
          Auto-send fee reminders on the 1st of the month
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={s.fee_require_approval} onChange={(e) => setS({ ...s, fee_require_approval: e.target.checked })} />
          Require admin approval before fee reminders are sent
        </label>
        <Field label="Fee follow-up day (optional)" tooltip="Send a second reminder on this day of the month, e.g. 10. Leave blank to disable.">
          <input
            className={inputCls}
            type="number"
            min={2}
            max={28}
            value={s.fee_followup_day ?? ''}
            onChange={(e) => setS({ ...s, fee_followup_day: e.target.value ? Number(e.target.value) : null })}
            placeholder="e.g. 10" autoComplete="off" />
        </Field>
        {/* 6C-2: school identity + display language. Logo is stored as a
            data URL in settings (max ~500 KB); it appears on certificates
            and ID cards. Language changes the navigation labels only — see
            lib/i18n.tsx for the honest coverage note. */}
        <Field label="School name">
          <input className={inputCls} value={s.school_name ?? ''} onChange={(e) => setS({ ...s, school_name: e.target.value })} placeholder="e.g. Demo Public School" autoComplete="off" />
        </Field>
        <Field label="Timezone">
          <select className={inputCls} value={s.timezone ?? 'Asia/Karachi'} onChange={(e) => setS({ ...s, timezone: e.target.value })}>
            <option value="Asia/Karachi">Asia/Karachi (Pakistan)</option>
            <option value="Asia/Dubai">Asia/Dubai (UAE)</option>
            <option value="Asia/Kolkata">Asia/Kolkata (India)</option>
            <option value="Asia/Dhaka">Asia/Dhaka (Bangladesh)</option>
            <option value="Europe/London">Europe/London (UK)</option>
            <option value="America/New_York">America/New_York (US East)</option>
            <option value="UTC">UTC</option>
          </select>
        </Field>
        <Field label="School address">
          <input className={inputCls} value={s.school_address ?? ''} onChange={(e) => setS({ ...s, school_address: e.target.value })} placeholder="Street, town/city" autoComplete="off" />
        </Field>
        <Field label="School phone">
          <input className={inputCls} value={s.school_phone ?? ''} onChange={(e) => setS({ ...s, school_phone: e.target.value })} placeholder="e.g. 03001234567" autoComplete="off" />
        </Field>
        {/* Registration profile (collected at signup) — read-only here;
            the editable School address above reflects the registered
            address. Rows show "—" when the backend has not returned a
            value (older schools registered before this profile existed). */}
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-900">Registration details</h3>
          <dl className="mt-2 space-y-1.5 text-sm">
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">Organization type</dt>
              <dd className="font-medium text-slate-800">{s.org_type ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">School category</dt>
              <dd className="font-medium text-slate-800">{s.category ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">Province</dt>
              <dd className="font-medium text-slate-800">{s.province ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">Tehsil</dt>
              <dd className="font-medium text-slate-800">{s.tehsil ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">District</dt>
              <dd className="font-medium text-slate-800">{s.district ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">Admin name</dt>
              <dd className="font-medium text-slate-800">{s.admin_name ?? '—'}</dd>
            </div>
            <div className="flex flex-wrap justify-between gap-x-4">
              <dt className="text-slate-500">Admin number</dt>
              <dd className="font-mono text-xs font-medium text-slate-800">{s.admin_phone_masked ?? '—'}</dd>
            </div>
          </dl>
        </div>
        <Field label="School logo" hint="Shown on certificates and ID cards. JPG/PNG up to ~500 KB.">
          {/* Round 5 (R2): the row used to be a non-wrapping flex row and
              the native file input is ~312px wide with no shrink — at a
              360px viewport it pushed the whole Settings page 63px past
              the viewport (reproduced exactly: input x=111, w=312,
              right edge 423). Wrap the row and let the input shrink to
              the card width instead. */}
          <div className="flex flex-wrap items-center gap-3">
            {s.logo_url ? <img src={s.logo_url} alt="School logo" className="h-12 max-w-[120px] rounded border border-slate-200 object-contain" /> : <span className="text-sm text-slate-500">No logo uploaded</span>}
            <input
              type="file"
              accept="image/*"
              className="min-w-0 flex-1"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                if (f.size > 500_000) {
                  push('error', 'Logo is too large — pick an image under 500 KB.');
                  return;
                }
                const reader = new FileReader();
                reader.onload = () => setS((prev) => (prev ? { ...prev, logo_url: String(reader.result) } : prev));
                reader.readAsDataURL(f);
              }}
            />
            {s.logo_url ? (
              <button type="button" className="text-sm font-medium text-red-600 hover:underline" onClick={() => setS({ ...s, logo_url: '' })}>Remove</button>
            ) : null}
          </div>
        </Field>
        <Field label="Language" tooltip="Changes the navigation labels (English / اردو). Forms and reports stay in English for now.">
          <select className={inputCls} value={s.language ?? 'en'} onChange={(e) => setS({ ...s, language: e.target.value as 'en' | 'ur' })}>
            <option value="en">English</option>
            <option value="ur">Urdu (اردو)</option>
          </select>
        </Field>
        <p className="text-sm text-slate-500">
          Message templates (SMS wording) live under <a className="font-medium text-brand-700 hover:underline" href="/messages">Messages → Templates</a>.
        </p>
        {/* 6D: idle/session timeout — enforced on refresh-token use; the frontend warns 2 min before. */}
        <Field label="Session timeout (minutes)" tooltip="Sign inactive sessions out after this long. 15–1440 minutes; default 120. A warning appears 2 minutes before sign-out.">
          <input
            className={inputCls}
            type="number"
            min={15}
            max={1440}
            value={s.session_timeout_minutes ?? 120}
            onChange={(e) => setS({ ...s, session_timeout_minutes: e.target.value ? Number(e.target.value) : 120 })}
            placeholder="120" autoComplete="off" />
        </Field>
        <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save settings'}</Button>
      </form>
      <ConfirmDialog
        open={confirming}
        title="Save these settings?"
        message="Are you sure? This will update the school settings — teacher reminder time, SMS provider, attendance mode, fee-reminder rules and the session timeout — for the whole school."
        confirmLabel="Save settings"
        tone="primary"
        busy={busy}
        onConfirm={doSave}
        onCancel={() => setConfirming(false)}
      />
      {view}
    </Card>
    {/* FINAL REBUILD (Module C): the number SMS is sent from — saved per
        school, separate from the settings above (its own endpoint). */}
    <SenderNumberSection />
    </>
  );
}

/** SMS sender number: the number shown to parents as the school's
 * sending number. Display-only — no send path uses it: messages go out
 * through the linked companion phone's SIM, or from the admin's own
 * phone via Approve & SMS. Saved per school. */
function SenderNumberSection() {
  const [s, setS] = useState<SenderNumberSettings | null>(null);
  const [number, setNumber] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { push, view } = useToast();

  useEffect(() => {
    api<SenderNumberSettings>('/sms/sender-number')
      .then((d) => {
        setS(d);
        setNumber(d.sender_number ?? '');
      })
      .catch(() => setError('Couldn’t load the sender number.'))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const d = await api<SenderNumberSettings>('/sms/sender-number', {
        method: 'PATCH',
        body: { sender_number: number.trim() === '' ? null : number.trim() },
      });
      setS(d);
      setNumber(d.sender_number ?? '');
      push('success', 'Sender number saved.');
    } catch (err) {
      push('error', errText(err));
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <Spinner label="Loading sender number…" />;

  return (
    <Card className="max-w-2xl p-5">
      <h2 className="text-base font-semibold">SMS sender number</h2>
      {error && <ErrorBanner message={error} />}
      <p className="mt-1 text-sm text-slate-500">
        SMS sender number — a label only.
        <Tooltip text="The number shown to parents as the school's sending number. It is a label only — messages go out through the linked companion phone's SIM, or from your own phone with Approve & SMS." />
        {s?.device_name
          ? ` Companion phone linked: ${s.device_name} (SIM ${s.device_online ? 'online' : 'offline'}).`
          : ' No companion phone is linked yet.'}
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="Sender number" hint="A valid Pakistani mobile number, e.g. 03001234567. Leave blank to clear it.">
          <input
            className={inputCls}
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            placeholder="e.g. 03001234567"
            autoComplete="off"
          />
        </Field>
        <Button onClick={() => void save()} disabled={busy}>{busy ? 'Saving…' : 'Save sender number'}</Button>
      </div>
      {s?.sender_number_masked && (
        <p className="mt-2 text-sm text-slate-500">
          Currently sending from <span className="font-mono text-xs">{s.sender_number_masked}</span>.
        </p>
      )}
      {view}
    </Card>
  );
}

/* ---------- Holidays ---------- */

function HolidaysTab() {
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [date, setDate] = useState('');
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmingAdd, setConfirmingAdd] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<Holiday | null>(null);
  const { push, view } = useToast();

  const load = useCallback(() => {
    setLoading(true);
    api<PageResult<Holiday>>('/holidays?limit=100')
      .then((d) => setHolidays(d.items))
      .catch(() => setError('Couldn’t load holidays.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const add = (e: FormEvent) => {
    e.preventDefault();
    setConfirmingAdd(true);
  };

  const doAdd = async () => {
    setConfirmingAdd(false);
    try {
      await api('/holidays', { method: 'POST', body: { date, name: name.trim() } });
      setDate('');
      setName('');
      push('success', 'Holiday added — no attendance or messages on that day.');
      load();
    } catch (err) {
      push('error', errText(err));
    }
  };

  const remove = async (h: Holiday) => {
    try {
      await api(`/holidays/${h.id}`, { method: 'DELETE' });
      load();
    } catch (err) {
      push('error', errText(err));
    }
  };

  if (loading) return <Spinner label="Loading holidays…" />;

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-500">
        Sundays are always non-school days.
        <Tooltip text="Add other holidays here — no attendance reminders or messages are sent on these dates." />
      </p>
      {error && <ErrorBanner message={error} onRetry={load} />}
      <Card className="p-5">
        <form onSubmit={add} className="flex flex-wrap items-end gap-3" autoComplete="off">
          <Field label="Date">
            <input className={inputCls} type="date" required value={date} onChange={(e) => setDate(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Holiday name">
            <input className={inputCls} required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Iqbal Day" autoComplete="off" />
          </Field>
          <Button type="submit">Add holiday</Button>
        </form>
      </Card>
      {holidays.length === 0 ? (
        <EmptyState title="No holidays added" body="Sundays are already treated as non-school days. Use the form above to add your first holiday." />
      ) : (
        <Card className="divide-y divide-slate-100">
          {holidays.map((h) => (
            <div key={h.id} className="flex items-center justify-between px-5 py-3 text-sm">
              <span>
                <strong>{fmtDate(h.date)}</strong> — {h.name}
              </span>
              <button className="font-medium text-red-600 hover:underline" onClick={() => setPendingRemove(h)}>Remove</button>
            </div>
          ))}
        </Card>
      )}
      <ConfirmDialog
        open={confirmingAdd}
        title="Add this holiday?"
        message={`Are you sure? This will add a holiday: ${name.trim() || '—'} on ${date || '—'}. No attendance reminders or messages will be sent on that day.`}
        confirmLabel="Add holiday"
        tone="primary"
        onConfirm={doAdd}
        onCancel={() => setConfirmingAdd(false)}
      />
      <ConfirmDialog
        open={pendingRemove !== null}
        title="Remove this holiday?"
        message={pendingRemove ? `Are you sure? This will remove the holiday ${pendingRemove.name} (${pendingRemove.date}) — attendance reminders and messages will run on that day again.` : ''}
        confirmLabel="Remove holiday"
        tone="danger"
        onConfirm={() => {
          const h = pendingRemove;
          setPendingRemove(null);
          if (h) remove(h);
        }}
        onCancel={() => setPendingRemove(null)}
      />
      {view}
    </div>
  );
}

/* ---------- Sessions & promotion ---------- */

function SessionsTab() {
  const [sessions, setSessions] = useState<AcademicSession[]>([]);
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [fromClass, setFromClass] = useState('');
  const [toClass, setToClass] = useState('');
  const [students, setStudents] = useState<Student[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pendingMakeCurrent, setPendingMakeCurrent] = useState<AcademicSession | null>(null);
  const [confirmingPromote, setConfirmingPromote] = useState(false);
  const { push, view } = useToast();

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      api<PageResult<AcademicSession>>('/sessions'),
      api<PageResult<ClassItem>>('/classes'),
    ])
      .then(([ss, cc]) => {
        setSessions(ss.items);
        setClasses(cc.items);
      })
      .catch(() => setError('Couldn’t load sessions.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  useEffect(() => {
    if (!fromClass) {
      setStudents([]);
      return;
    }
    api<PageResult<Student>>(`/classes/${fromClass}/students?limit=200`)
      .then((d) => setStudents(d.items))
      .catch(() => undefined);
  }, [fromClass]);

  const makeCurrent = async (id: string) => {
    try {
      await api(`/sessions/${id}/make-current`, { method: 'POST' });
      push('success', 'Session set as current.');
      load();
    } catch (e) {
      push('error', errText(e));
    }
  };

  const promote = async () => {
    // Runs ONLY from the ConfirmDialog onConfirm below.
    const current = sessions.find((s) => s.is_current);
    if (!current) {
      push('error', 'Set a current session first.');
      return;
    }
    if (selected.size === 0 || !toClass) {
      push('error', 'Pick a target class and at least one student.');
      return;
    }
    try {
      await api('/promotions', {
        method: 'POST',
        body: { session_id: current.id, mappings: [...selected].map((student_id) => ({ student_id, to_class_id: toClass })) },
      });
      push('success', `${selected.size} student(s) promoted.`);
      setSelected(new Set());
    } catch (e) {
      push('error', errText(e));
    }
  };

  if (loading) return <Spinner label="Loading sessions…" />;

  return (
    <div className="space-y-5">
      {error && <ErrorBanner message={error} onRetry={load} />}
      <Card className="p-5">
        <h2 className="text-base font-semibold">Academic sessions</h2>
        <ul className="mt-3 divide-y divide-slate-100">
          {sessions.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
              <span className="font-medium">{s.name}</span>
              <span className="text-slate-500">{fmtDate(s.start_date)} → {fmtDate(s.end_date)}</span>
              {s.is_current ? <Badge tone="green">Current</Badge> : (
                <Button variant="ghost" onClick={() => setPendingMakeCurrent(s)}>Make current</Button>
              )}
            </li>
          ))}
          {sessions.length === 0 && <li className="py-2 text-sm text-slate-500">No sessions yet.</li>}
        </ul>
      </Card>

      <Card className="p-5">
        <h2 className="text-base font-semibold">Promote students to the next class</h2>
        <p className="mt-1 text-sm text-slate-500">Pick a class, select students, and move them to their next class for the current session.</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label="From class">
            <select className={inputCls} value={fromClass} onChange={(e) => { setFromClass(e.target.value); setSelected(new Set()); }}>
              <option value="">Select…</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>Class {displayClass(c)}</option>
              ))}
            </select>
          </Field>
          <Field label="To class">
            <select className={inputCls} value={toClass} onChange={(e) => setToClass(e.target.value)}>
              <option value="">Select…</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>Class {displayClass(c)}</option>
              ))}
            </select>
          </Field>
        </div>
        {students.length > 0 && (
          <>
            <ul className="mt-4 divide-y divide-slate-100">
              {students.map((s) => (
                <li key={s.id} className="flex items-center gap-3 py-2 text-sm">
                  <input
                    type="checkbox"
                    checked={selected.has(s.id)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(s.id);
                      else next.delete(s.id);
                      setSelected(next);
                    }}
                  />
                  <span className="font-medium">{s.name}</span>
                  <span className="text-slate-500">Roll {s.roll_no ?? '—'}</span>
                </li>
              ))}
            </ul>
            <Button className="mt-4" onClick={() => setConfirmingPromote(true)} disabled={selected.size === 0 || !toClass}>
              Promote {selected.size} student(s)
            </Button>
          </>
        )}
      </Card>
      <ConfirmDialog
        open={pendingMakeCurrent !== null}
        title="Make this the current session?"
        message={pendingMakeCurrent ? `Are you sure? This will make "${pendingMakeCurrent.name}" the current academic session. Promotions and new records will use it.` : ''}
        confirmLabel="Make current"
        tone="primary"
        onConfirm={() => {
          const s = pendingMakeCurrent;
          setPendingMakeCurrent(null);
          if (s) makeCurrent(s.id);
        }}
        onCancel={() => setPendingMakeCurrent(null)}
      />
      <ConfirmDialog
        open={confirmingPromote}
        title={`Promote ${selected.size} student(s)?`}
        message={`Are you sure? This will move ${selected.size} selected student(s) to ${classes.find((c) => c.id === toClass) ? `Class ${displayClass(classes.find((c) => c.id === toClass)!)}` : 'the selected class'} for the current session. This changes their class enrolment.`}
        confirmLabel={`Promote ${selected.size} student(s)`}
        tone="primary"
        onConfirm={() => {
          setConfirmingPromote(false);
          promote();
        }}
        onCancel={() => setConfirmingPromote(false)}
      />
      {view}
    </div>
  );
}

/* ---------- Clerk logins ---------- */

function UsersTab() {
  const [users, setUsers] = useState<{ id: string; email: string; role: string }[]>([]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [confirmingCreate, setConfirmingCreate] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<{ id: string; email: string } | null>(null);
  const { push, view } = useToast();

  const load = useCallback(() => {
    setLoading(true);
    api<PageResult<{ id: string; email: string; role: string }>>('/users')
      .then((d) => setUsers(d.items))
      .catch(() => setError('Couldn’t load users.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const create = (e: FormEvent) => {
    e.preventDefault();
    setConfirmingCreate(true);
  };

  const doCreate = async () => {
    setConfirmingCreate(false);
    try {
      await api('/users/clerks', { method: 'POST', body: { email: email.trim(), password } });
      setEmail('');
      setPassword('');
      push('success', 'Clerk login created. Clerks can mark fees and view records — they cannot manage users, settings, links, or approve messages.');
      load();
    } catch (err) {
      push('error', errText(err));
    }
  };

  const remove = async (id: string) => {
    try {
      await api(`/users/${id}`, { method: 'DELETE' });
      load();
    } catch (err) {
      push('error', errText(err));
    }
  };

  if (loading) return <Spinner label="Loading users…" />;

  return (
    <div className="space-y-4">
      {error && <ErrorBanner message={error} onRetry={load} />}
      <Card className="p-5">
        <h2 className="text-base font-semibold">Create a clerk login</h2>
        <form onSubmit={create} className="mt-3 flex flex-wrap items-end gap-3" autoComplete="off">
          <Field label="Clerk email">
            <input className={inputCls} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="clerk@school.pk" autoComplete="off" />
          </Field>
          <Field label="Password" hint="At least 8 characters.">
            <input className={inputCls} type="password" required value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
          </Field>
          <Button type="submit">Create clerk</Button>
        </form>
      </Card>
      <Card className="divide-y divide-slate-100">
        {users.map((u) => (
          <div key={u.id} className="flex items-center justify-between px-5 py-3 text-sm">
            <span>
              <span className="font-medium">{u.email}</span>{' '}
              <Badge tone={u.role === 'admin' ? 'blue' : 'slate'}>{u.role}</Badge>
            </span>
            {u.role !== 'admin' && (
              <button className="font-medium text-red-600 hover:underline" onClick={() => setPendingRemove({ id: u.id, email: u.email })}>Delete</button>
            )}
          </div>
        ))}
        {users.length === 0 && <p className="px-5 py-4 text-sm text-slate-500">No users yet — create the first clerk login above.</p>}
      </Card>
      <ConfirmDialog
        open={confirmingCreate}
        title="Create this clerk login?"
        message={`Are you sure? This will create a clerk login for ${email.trim() || '—'}. Clerks can mark fees and view records — they cannot manage users, settings, links, or approve messages.`}
        confirmLabel="Create clerk"
        tone="primary"
        onConfirm={doCreate}
        onCancel={() => setConfirmingCreate(false)}
      />
      <ConfirmDialog
        open={pendingRemove !== null}
        title="Delete this user?"
        message={pendingRemove ? `Are you sure? This will delete the login for ${pendingRemove.email}. That person will no longer be able to log in.` : ''}
        confirmLabel="Delete user"
        tone="danger"
        onConfirm={() => {
          const u = pendingRemove;
          setPendingRemove(null);
          if (u) remove(u.id);
        }}
        onCancel={() => setPendingRemove(null)}
      />
      {view}
    </div>
  );
}

/* ---------- Scheduled jobs ---------- */

function JobsTab() {
  const [jobs, setJobs] = useState<JobStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    api<JobStatus>('/jobs/status')
      .then(setJobs)
      .catch(() => setError('Couldn’t load job status.'))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <Spinner label="Loading job status…" />;
  if (!jobs) return <ErrorBanner message={error || 'Job status unavailable.'} />;

  // Round 5 (F12): render every job the API returns (all six), with its
  // own description, schedule and last-run state. The old code hardcoded
  // 3 rows and read a flat shape the API never returned, so the tab
  // showed 3 rows all stuck on "Last run: —" and hid fee_followup,
  // scheduled_messages and school_backup entirely. Job names are shown
  // in plain words (underscores become spaces); last-run state comes
  // from this school's entry (the API is tenant-scoped).
  const labelOf = (name: string) =>
    name
      .split('_')
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
      .join(' ');
  const entries = Array.isArray(jobs.jobs) ? jobs.jobs : [];

  return (
    <Card className="p-5">
      <h2 className="text-base font-semibold">Scheduled jobs</h2>
      <p className="mt-1 text-sm text-slate-500">
        Scheduled jobs.
        <Tooltip text="Fee reminders skip Sundays and holidays; paid students are never reminded. Last-run state resets when the server restarts." />
      </p>
      {entries.length === 0 ? (
        <div className="mt-4">
          <EmptyState title="No scheduled jobs" body="The server reported no jobs. Try reloading the page." />
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-slate-100">
          {entries.map((j) => {
            const mine = j.schools?.[0];
            return (
              <li key={j.name} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{labelOf(j.name)}</p>
                  <p className="text-slate-500">{j.description || `Runs ${j.schedule}`}</p>
                  <p className="text-xs text-slate-500">Schedule: {j.schedule}</p>
                </div>
                <span className="text-right text-slate-600">
                  Last run: {fmtDateTime(mine?.last_run_at)}
                  {mine?.last_status && mine.last_status !== 'never' ? ` (${mine.last_status})` : ''}
                  {mine && mine.runs > 0 ? ` · ${mine.runs} run${mine.runs === 1 ? '' : 's'}` : ''}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/* ---------- Audit log ---------- */

function AuditTab() {
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [action, setAction] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    api<PageResult<AuditLog>>(`/audit-logs?limit=100${action ? `&action=${encodeURIComponent(action)}` : ''}`)
      .then((d) => setLogs(d.items))
      .catch(() => setError('Couldn’t load audit log.'))
      .finally(() => setLoading(false));
  }, [action]);

  useEffect(load, [load]);

  if (loading) return <Spinner label="Loading audit log…" />;

  return (
    <div className="space-y-4">
      {error && <ErrorBanner message={error} onRetry={load} />}
      <div className="flex gap-2">
        <select className={inputCls + ' w-auto'} value={action} onChange={(e) => setAction(e.target.value)}>
          <option value="">All actions</option>
          <option value="attendance.submit">Attendance submitted</option>
          <option value="fee.pay">Fee paid</option>
          <option value="message.approve">Message approved</option>
          <option value="message.send">Message sent</option>
          <option value="student.create">Student created</option>
        </select>
      </div>
      {logs.length === 0 ? (
        <EmptyState title="No audit entries" body="Every change — attendance, fees, messages — is recorded here." />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[640px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3">When</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Action</th>
                <th className="px-4 py-3">Entity</th>
                <th className="px-4 py-3">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.map((l) => (
                <tr key={l.id} className="align-top hover:bg-slate-50">
                  <td className="px-4 py-2.5 text-xs">{fmtDateTime(l.created_at)}</td>
                  <td className="px-4 py-2.5">
                    {l.actor_email ? (
                      <span className="break-all text-slate-800">{l.actor_email}</span>
                    ) : (
                      <>
                        <Badge tone="slate">{l.actor_type}</Badge>
                        {l.actor_id ? (
                          <span className="ml-2 break-all text-xs text-slate-500">{l.actor_id.slice(0, 8)}</span>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs">{l.action}</td>
                  <td className="px-4 py-2.5">{l.entity}</td>
                  <td className="px-4 py-2.5 text-xs text-slate-600">{JSON.stringify(l.details)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
