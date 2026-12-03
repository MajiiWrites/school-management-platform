import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api, ApiClientError } from '../lib/api';
import type { AttendanceStatus, TeacherLinkData } from '../lib/types';
import { Badge, Button, Card, EmptyState, Spinner } from '../components/ui';
import Tooltip from '../components/Tooltip';
import ConfirmDialog from '../components/ConfirmDialog';
import DeveloperFooter from '../components/DeveloperFooter';
import { Brand } from '../components/Brand';
import { usePageMeta } from '../lib/pageMeta';
import { cx } from '../lib/utils';

type StatusMap = Record<string, AttendanceStatus>;

const STATUS_LABEL: Record<AttendanceStatus, string> = {
  present: 'Present',
  absent: 'Absent',
  leave: 'Leave',
};

function pendingKey(token: string): string {
  return `smp_pending_attendance_${token}`;
}
function cacheKey(token: string): string {
  return `smp_teacher_link_${token}`;
}
function draftKey(token: string, date: string): string {
  return `smp_attendance_draft_${token}_${date}`;
}

export default function TeacherLinkPage() {
  usePageMeta('Teacher attendance link — آسان تعلیم', 'Take class attendance from your teacher link — no login needed.');
  const { token } = useParams<{ token: string }>();
  const [data, setData] = useState<TeacherLinkData | null>(null);
  const [statuses, setStatuses] = useState<StatusMap>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // Locked view (2026-12-04): today's attendance was already submitted
  // and the admin has not unlocked it. Shows ONLY "Attendance already
  // submitted" — no roster, no counts, no form. Distinct from `saved`
  // (this session's own successful submit).
  const [locked, setLocked] = useState(false);
  const [pendingOffline, setPendingOffline] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [confirmingSubmit, setConfirmingSubmit] = useState(false);
  // Class attendance code (2026-12-03): admin-set per class, minimum 4
  // digits. The roster stays hidden until the teacher enters it.
  const [code, setCode] = useState('');
  const [codeNeeded, setCodeNeeded] = useState(false);
  const [codeVerified, setCodeVerified] = useState(false);
  const [codeError, setCodeError] = useState('');
  const [verifying, setVerifying] = useState(false);

  // Apply a verified roster: saved statuses first, then any marks the
  // teacher already made on this device (disconnect recovery).
  // A locked day (submitted, not unlocked) shows no roster at all.
  const applyRoster = useCallback((d: TeacherLinkData, verified: boolean) => {
    setData(d);
    setCodeVerified(Boolean(d.code_verified));
    if (verified) localStorage.setItem(cacheKey(token!), JSON.stringify(d));
    if (d.already_submitted && d.attendance_unlocked !== true) {
      setLocked(true);
      setSaved(false);
      setStatuses({});
      return;
    }
    setLocked(false);
    const initial: StatusMap = {};
    d.students.forEach((s) => {
      initial[s.id] = s.status ?? 'present';
    });
    // A failed submit left a pending payload on this device: restore the
    // teacher's own marks instead of resetting everything to Present.
    const pendingRaw = localStorage.getItem(pendingKey(token!));
    if (pendingRaw) {
      try {
        const pending = JSON.parse(pendingRaw) as { date?: string; records: { student_id: string; status: AttendanceStatus }[] };
        if (!pending.date || pending.date === d.date) {
          pending.records.forEach((r) => {
            if (r.student_id in initial) initial[r.student_id] = r.status;
          });
        }
      } catch { /* corrupt draft — ignore, use server statuses */ }
    }
    // Same for the continuously saved draft (marks made before a
    // disconnect, even if submit was never pressed).
    const draftRaw = localStorage.getItem(draftKey(token!, d.date));
    if (draftRaw) {
      try {
        const draft = JSON.parse(draftRaw) as StatusMap;
        Object.entries(draft).forEach(([id, st]) => {
          if (id in initial) initial[id] = st;
        });
      } catch { /* ignore */ }
    }
    setStatuses(initial);
  }, [token]);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const d = await api<TeacherLinkData>(`/t/${token}`, { public: true });
      if (d.code_required && !d.code_verified) {
        // Code gate: show only the class label; the roster is withheld.
        setData(d);
        setCodeNeeded(true);
        setCodeVerified(false);
      } else {
        setCodeNeeded(false);
        setCodeVerified(Boolean(d.code_verified));
        applyRoster(d, true);
      }
    } catch (e) {
      // Offline? Fall back to the cached class list so the teacher can still mark.
      const cached = localStorage.getItem(cacheKey(token));
      if (cached) {
        const d = JSON.parse(cached) as TeacherLinkData;
        // A cache from before the code gate must not bypass it: only a
        // roster cached AFTER a code verification may open offline.
        if (d.code_required && !d.code_verified) {
          setData(d);
          setCodeNeeded(true);
        } else {
          applyRoster(d, false);
          setError('You are offline — showing the last loaded class list. Your attendance will be sent when you are back online.');
        }
      } else if (e instanceof ApiClientError) {
        setError(
          e.status === 404
            ? 'This attendance link is invalid or has been revoked. Please ask the school admin for a new link.'
            : e.message,
        );
      } else {
        setError('Couldn’t open this link. Check your connection and try again.');
      }
    } finally {
      setLoading(false);
    }
  }, [token, applyRoster]);

  const verifyCode = async () => {
    if (!token || !/^\d{4,}$/.test(code.trim())) {
      setCodeError('Enter the class code — at least 4 digits.');
      return;
    }
    setVerifying(true);
    setCodeError('');
    try {
      const d = await api<TeacherLinkData>(`/t/${token}/verify`, { method: 'POST', body: { code: code.trim() }, public: true });
      setCodeVerified(true);
      setCodeNeeded(false);
      applyRoster(d, true);
    } catch (e) {
      setCodeError(
        e instanceof ApiClientError && e.status === 401
          ? 'Wrong code. Ask your school admin for this class attendance code.'
          : e instanceof ApiClientError
            ? e.message
            : 'Couldn’t verify the code. Check your connection and try again.',
      );
    } finally {
      setVerifying(false);
    }
  };

  // Track connectivity + auto-retry any pending offline submission.
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!token) return;
    const raw = localStorage.getItem(pendingKey(token));
    setPendingOffline(Boolean(raw));
  }, [token, saved]);

  // Save the teacher's marks on this device as they tap, so a disconnect
  // at submit time never loses them: reopening the link (after the code)
  // restores exactly what was marked.
  useEffect(() => {
    if (!token || !data || saved || locked || data.students.length === 0) return;
    try {
      localStorage.setItem(draftKey(token, data.date), JSON.stringify(statuses));
    } catch { /* storage full/blocked — marks still work this session */ }
  }, [token, data, statuses, saved, locked]);

  const submit = useCallback(async () => {
    if (!token || !data) return;
    // Coded class + code not entered this visit (e.g. roster restored
    // from the offline cache): the code must be entered before any
    // submit — the marks stay saved on the device meanwhile.
    if (data.code_required && !code.trim()) {
      setCodeNeeded(true);
      setCodeVerified(false);
      setCodeError('Enter the class code to submit attendance.');
      return;
    }
    const records = data.students.map((s) => ({ student_id: s.id, status: statuses[s.id] ?? 'present' }));
    const payload = { records, date: data.date, ...(code.trim() ? { code: code.trim() } : {}) };
    setSaving(true);
    try {
      await api(`/t/${token}/submit`, { method: 'POST', body: payload, public: true });
      localStorage.removeItem(pendingKey(token));
      localStorage.removeItem(draftKey(token, data.date));
      setPendingOffline(false);
      setSaved(true);
    } catch (e) {
      // Network failure → store locally, retry when online.
      const isNetwork =
        !navigator.onLine || !(e instanceof ApiClientError) || e.status === 0;
      if (isNetwork) {
        localStorage.setItem(pendingKey(token), JSON.stringify(payload));
        setPendingOffline(true);
      } else if (e instanceof ApiClientError && e.status === 409) {
        // Already submitted (or a non-school day): the pending payload
        // is stale — the server already has today's state. Drop it, then
        // reload so the page shows the authoritative locked /
        // non-school-day state instead of a misleading "saved" card.
        localStorage.removeItem(pendingKey(token));
        setPendingOffline(false);
        await load();
      } else if (e instanceof ApiClientError && e.status === 401) {
        // Code changed/rejected at submit: send the teacher back to the
        // code screen instead of swallowing the marks (draft is saved).
        setCodeNeeded(true);
        setCodeVerified(false);
        setCodeError('Wrong code. Enter the class code again to submit.');
        setError(e.message);
      } else {
        setError(e instanceof ApiClientError ? e.message : 'Couldn’t save attendance.');
      }
    } finally {
      setSaving(false);
    }
  }, [token, data, statuses, codeVerified, code, load]);

  // Auto-retry pending payload when connectivity returns.
  useEffect(() => {
    if (!online || !pendingOffline || saved || locked) return;
    submit();
  }, [online, pendingOffline, saved, locked, submit]);

  const setAll = (status: AttendanceStatus) => {
    if (!data) return;
    const next: StatusMap = {};
    data.students.forEach((s) => {
      next[s.id] = status;
    });
    setStatuses(next);
  };

  const counts = data
    ? data.students.reduce(
        (acc, s) => {
          acc[statuses[s.id] ?? 'present'] += 1;
          return acc;
        },
        { present: 0, absent: 0, leave: 0 } as Record<AttendanceStatus, number>,
      )
    : null;

  // Fix C (Phase 9): the API used to return only display_name, so
  // data.class.name/section were undefined ("Class -" / "undefined-
  // undefined"). The API now returns name + section; fall back to
  // display_name for copies cached on the device before the fix.
  const classLabel = data
    ? data.class.name && data.class.section
      ? `${data.class.name}-${data.class.section}`
      : (data.class.display_name ?? '—')
    : '—';

  if (loading) return <Spinner label="Opening attendance…" />;

  return (
    <div className="mx-auto min-h-screen w-full max-w-2xl bg-slate-50 px-4 py-6">
      <div className="mb-4 text-center">
        <Brand size="md" />
        <p className="text-sm text-slate-500">Teacher attendance — no login needed</p>
      </div>

      {!online && (
        <p className="mb-4 rounded-lg bg-amber-100 px-4 py-2 text-center text-sm font-medium text-amber-800">
          You are offline. You can still mark attendance — it will be sent automatically when you are back online.
        </p>
      )}

      {error && (
        <p className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>
      )}

      {codeNeeded ? (
        <Card className="p-6 text-center">
          <p className="text-4xl">🔒</p>
          <h1 className="mt-2 text-xl font-bold text-slate-900">
            Class {classLabel}
          </h1>
          <p className="mt-1 text-sm text-slate-500">Date: {data?.date}</p>
          <p className="mt-3 text-sm text-slate-700">
            This class needs its attendance code. Enter the code your school admin gave you — at least 4 digits.
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void verifyCode();
            }}
            className="mt-4 space-y-3"
          >
            <input
              className="w-full rounded-lg border border-slate-300 px-4 py-3 text-center text-2xl font-semibold tracking-[0.3em]"
              inputMode="numeric"
              autoComplete="off"
              placeholder="••••"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              autoFocus
            />
            {codeError && <p className="text-sm text-red-600">{codeError}</p>}
            <Button type="submit" disabled={verifying || code.trim().length < 4} className="w-full py-3 text-base">
              {verifying ? 'Checking…' : 'Open attendance'}
            </Button>
          </form>
          <p className="mt-3 text-xs text-slate-500">
            Don&apos;t know the code? Ask your school admin.
            <Tooltip text="The code is never shown on this page." />
          </p>
        </Card>
      ) : locked && data ? (
        <Card className="p-6 text-center">
          <p className="text-4xl">🔒</p>
          <h1 className="mt-2 text-xl font-bold text-slate-900">Attendance already submitted</h1>
          <p className="mt-1 text-sm text-slate-500">
            Class {classLabel} · {data.date}
          </p>
          <p className="mt-3 text-xs text-slate-500">
            If something is wrong, ask the school admin to unlock it.
          </p>
        </Card>
      ) : saved && data ? (
        <Card className="p-6 text-center">
          <p className="text-4xl">✅</p>
          <h1 className="mt-2 text-xl font-bold text-slate-900">Attendance saved</h1>
          <p className="mt-1 text-sm text-slate-500">
            Class {classLabel} · {data.date}
          </p>
          <p className="mt-3 text-sm text-slate-700">
            {counts?.present ?? 0} present · {counts?.absent ?? 0} absent · {counts?.leave ?? 0} on leave
          </p>
          {pendingOffline && (
            <p className="mt-3 rounded-lg bg-amber-100 px-3 py-2 text-sm text-amber-800">
              Saved on this device — will be sent to the school when you are back online.
            </p>
          )}
          <p className="mt-4 text-xs text-slate-500">
            Attendance for this class today is locked. If something is wrong, ask the school admin to unlock it.
          </p>
        </Card>
      ) : data?.non_school_day ? (
        <Card className="p-6 text-center">
          <p className="text-4xl">📅</p>
          <h1 className="mt-2 text-xl font-bold text-slate-900">No attendance today</h1>
          <p className="mt-1 text-sm text-slate-500">
            Class {classLabel} · {data.date}
          </p>
          <p className="mt-3 text-sm text-slate-700">Today is a Sunday or a school holiday.</p>
        </Card>
      ) : data ? (
        <>
          <Card className="mb-4 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h1 className="text-lg font-bold text-slate-900">
                  Class {classLabel}
                </h1>
                <p className="text-sm text-slate-500">Date: {data.date}</p>
              </div>
              <Badge tone="blue">{data.students.length} students</Badge>
            </div>
            {counts && (
              <p className="mt-2 text-sm text-slate-600">
                {counts.present} present · {counts.absent} absent · {counts.leave} on leave
              </p>
            )}
            <div className="mt-3 flex gap-2">
              <Button variant="secondary" onClick={() => setAll('present')}>
                Mark all present
              </Button>
              <Button variant="secondary" onClick={() => setAll('absent')}>
                Mark all absent
              </Button>
            </div>
          </Card>

          {data.students.length === 0 ? (
            <EmptyState title="No students in this class yet" body="Ask the school admin to add students first." />
          ) : (
            <ul className="space-y-2">
              {data.students.map((s, i) => {
                const st = statuses[s.id] ?? 'present';
                return (
                  <li key={s.id} className="rounded-xl border border-slate-200 bg-white p-3">
                    <div className="flex items-center gap-3">
                      <span className="w-6 text-sm font-medium text-slate-500">{s.roll_no ?? i + 1}</span>
                      <span className="flex-1 text-sm font-medium text-slate-900">{s.name}</span>
                    </div>
                    <div className="mt-2 grid grid-cols-3 gap-1.5">
                      {(Object.keys(STATUS_LABEL) as AttendanceStatus[]).map((opt) => (
                        <button
                          key={opt}
                          onClick={() => setStatuses((m) => ({ ...m, [s.id]: opt }))}
                          className={cx(
                            'rounded-lg border px-2 py-2 text-xs font-semibold',
                            st === opt
                              ? opt === 'present'
                                ? 'border-brand-700 bg-brand-700 text-white'
                                : opt === 'absent'
                                  ? 'border-red-600 bg-red-600 text-white'
                                  : 'border-amber-600 bg-amber-600 text-white'
                              : 'border-slate-300 bg-white text-slate-600',
                          )}
                        >
                          {STATUS_LABEL[opt]}
                        </button>
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <Button
            disabled={saving || data.students.length === 0}
            onClick={() => setConfirmingSubmit(true)}
            className="mt-5 w-full py-3 text-base"
          >
            {saving ? 'Saving…' : 'Save attendance'}
          </Button>
          <ConfirmDialog
            open={confirmingSubmit}
            title="Submit attendance?"
            message={
              counts
                ? `Are you sure? This will submit attendance for Class ${classLabel} (${data.date}): ${counts.present} present, ${counts.absent} absent, ${counts.leave} on leave. Students on leave get NO absent message. One submission per class per day — it locks afterwards and only the admin can unlock it.`
                : ''
            }
            confirmLabel="Submit attendance"
            tone="primary"
            busy={saving}
            onConfirm={() => {
              setConfirmingSubmit(false);
              submit();
            }}
            onCancel={() => setConfirmingSubmit(false)}
          />
          {pendingOffline && (
            <p className="mt-3 rounded-lg bg-amber-100 px-3 py-2 text-center text-sm text-amber-800">
              Saved on this device — will be sent when you are back online.
            </p>
          )}
          <p className="mt-3 text-center text-xs text-slate-500">
            One submission per class per day. Only the admin can unlock it afterwards.
          </p>
        </>
      ) : (
        <EmptyState title="Link could not be opened" body="Ask the school admin for a fresh attendance link." />
      )}
      <DeveloperFooter />
    </div>
  );
}
