// Admin profile page (2026-12-04 follow-up, item 4b): the logged-in
// admin's own data and the school's details in one place. Display-only
// wherever no edit endpoint exists — email and password genuinely
// cannot be changed here yet, and the page says so instead of faking
// a form. Admin-only (RequireAdmin in App.tsx); the name comes from
// GET /auth/me (toPublicUser gained `name` in this batch) — never
// from the settings `admin_name`, which is the earliest-created admin
// and may not be the viewer.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { api, ApiClientError } from '../lib/api';
import type { AcademicSession, PageResult, SchoolSettings } from '../lib/types';
import { Badge, Card, ErrorBanner, Spinner } from '../components/ui';

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : 'Couldn’t load your profile.';
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-0.5 border-b border-slate-100 py-2.5 last:border-b-0">
      <dt className="w-36 shrink-0 text-sm text-slate-500">{label}</dt>
      <dd className="text-sm font-medium text-slate-900">{value}</dd>
    </div>
  );
}

export default function AdminPage() {
  const { user } = useAuth();
  const [settings, setSettings] = useState<SchoolSettings | null>(null);
  const [sessions, setSessions] = useState<AcademicSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [s, sess] = await Promise.all([
          api<SchoolSettings>('/settings'),
          api<PageResult<AcademicSession>>('/sessions'),
        ]);
        if (cancelled) return;
        setSettings(s);
        setSessions(sess.items ?? []);
      } catch (e) {
        if (!cancelled) setError(errText(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) return <Spinner label="Loading your profile…" />;

  const current = sessions.find((s) => s.is_current);
  const profile = settings ?? null;

  return (
    <div>
      <h1 className="text-xl font-semibold">My profile</h1>
      <p className="mt-1 text-sm text-slate-500">Your account and your school, in one place.</p>
      {error && <ErrorBanner message={error} />}

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="text-base font-semibold">Profile</h2>
          <dl className="mt-2">
            <Row label="Name" value={user?.name?.trim() ? user.name : '—'} />
            <Row label="Email" value={user?.email ?? '—'} />
            <Row label="Role" value={user?.role ? user.role.replace('_', ' ') : '—'} />
            <Row
              label="Email verified"
              value={user?.email_verified === true ? 'Yes' : user?.email_verified === false ? 'No' : '—'}
            />
            <Row
              label="Two-factor sign-in"
              value={user?.totp_enabled === true ? 'On' : user?.totp_enabled === false ? 'Off' : '—'}
            />
          </dl>
          <p className="mt-3 text-sm text-slate-500">
            Email and password can&rsquo;t be changed here yet.
            <Link className="ml-1 font-medium text-brand-700 hover:underline" to="/security">
              Security →
            </Link>
          </p>
        </Card>

        <Card className="p-5">
          <h2 className="text-base font-semibold">School</h2>
          {profile === null ? (
            <p className="mt-2 text-sm text-slate-500">School details are unavailable right now.</p>
          ) : (
            <>
              <dl className="mt-2">
                <Row label="School name" value={profile.school_name?.trim() ? profile.school_name : '—'} />
                <Row label="Address" value={profile.school_address?.trim() ? profile.school_address : '—'} />
                <Row label="Phone" value={profile.school_phone?.trim() ? profile.school_phone : '—'} />
                <Row label="Timezone" value={profile.timezone ?? '—'} />
                <Row label="Language" value={profile.language === 'ur' ? 'Urdu' : 'English'} />
                <Row
                  label="Current session"
                  value={current ? `${current.name} (${current.start_date} – ${current.end_date})` : '—'}
                />
                {profile.tehsil && <Row label="Tehsil" value={profile.tehsil} />}
                {profile.district && <Row label="District" value={profile.district} />}
                {profile.province && <Row label="Province" value={profile.province} />}
                {profile.category && <Row label="Category" value={profile.category} />}
                {profile.org_type && <Row label="Type" value={profile.org_type} />}
              </dl>
              <p className="mt-3">
                <Link className="text-sm font-medium text-brand-700 hover:underline" to="/settings">
                  Edit school details in Settings →
                </Link>
              </p>
            </>
          )}
          <p className="mt-3 flex items-center gap-2 text-sm">
            Gemini key:{' '}
            {profile === null ? (
              <span className="text-slate-500">—</span>
            ) : profile.gemini_configured ? (
              <Badge tone="green">Connected</Badge>
            ) : (
              <Badge tone="amber">Not connected</Badge>
            )}
          </p>
        </Card>
      </div>
    </div>
  );
}
