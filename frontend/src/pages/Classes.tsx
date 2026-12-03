import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiClientError, isAbortError } from '../lib/api';
import { LIVE_SEARCH_DEBOUNCE_MS } from '../lib/search';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import LiveSearchInput, { HighlightedText } from '../components/LiveSearchInput';
import type { ClassItem, PageResult, StaffItem, Student } from '../lib/types';
import { displayClass } from '../lib/utils';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, inputCls, Modal, Spinner, useToast } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';
import Tooltip from '../components/Tooltip';
import StudentsPanel from './StudentsPanel';

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : "Couldn’t load classes.";
}

export default function ClassesPage() {
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<ClassItem | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ClassItem | null>(null);
  // FINAL REBUILD Point 3: live class filter (client-side — the class
  // list is small; the student search below stays server-side). Typing
  // filters on every keystroke after a ~200 ms debounce; matches are
  // highlighted on the card.
  const [classSearch, setClassSearch] = useState('');
  const debouncedClassSearch = useDebouncedValue(classSearch, LIVE_SEARCH_DEBOUNCE_MS);
  const filteredClasses = useMemo(() => {
    const q = debouncedClassSearch.trim().toLowerCase();
    if (!q) return classes;
    return classes.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.section.toLowerCase().includes(q) ||
        displayClass(c).toLowerCase().includes(q) ||
        c.teacher_name.toLowerCase().includes(q),
    );
  }, [classes, debouncedClassSearch]);
  const { push, view } = useToast();

  const load = useCallback(() => {
    setLoading(true);
    api<PageResult<ClassItem>>('/classes')
      .then((d) => {
        setClasses(d.items);
        setError('');
      })
      .catch(() => setError('Couldn’t load classes.'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, []);

  const remove = async (c: ClassItem) => {
    try {
      const res = await api<{ students_moved?: number }>(`/classes/${c.id}`, { method: 'DELETE' });
      const moved = res.students_moved ?? 0;
      push('success', moved > 0 ? `Class moved to the Recycle Bin, along with ${moved} student(s) — all restorable within 30 days.` : 'Class moved to the Recycle Bin.');
      load();
    } catch (e) {
      push('error', errText(e));
    }
  };

  if (loading) return <Spinner label="Loading classes…" />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Classes</h1>
          <p className="text-sm text-slate-500">Each class has a teacher and a secure attendance link.</p>
        </div>
        <div className="flex gap-2">
          <Link
            to="/recycle-bin"
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            ♻ Recycle Bin
          </Link>
          <Button
            onClick={() => {
              setEditing(null);
              setShowForm(true);
            }}
          >
            + Add class
          </Button>
        </div>
      </div>

      {error && <ErrorBanner message={error} onRetry={load} />}
      {classes.length > 0 && (
        <LiveSearchInput
          value={classSearch}
          onChange={setClassSearch}
          placeholder="Search classes by name or teacher…"
          ariaLabel="Search classes"
        />
      )}
      {classes.length === 0 && !error && (
        <EmptyState
          title="No classes yet"
          body="Add your first class, then upload its student list."
          actionLabel="Add your first class"
          onAction={() => {
            setEditing(null);
            setShowForm(true);
          }}
        />
      )}

      {classes.length > 0 && filteredClasses.length === 0 && (
        <EmptyState
          title="No class found"
          body={`No class matches "${debouncedClassSearch.trim()}". Try a different class name or teacher name.`}
        />
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {filteredClasses.map((c) => (
          <ClassCard key={c.id} c={c} query={debouncedClassSearch} onEdit={() => { setEditing(c); setShowForm(true); }} onDelete={() => setPendingDelete(c)} onChanged={load} push={push} />
        ))}
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this class?"
        message={
          pendingDelete
            ? `Are you sure? This will move Class ${displayClass(pendingDelete)}${(pendingDelete.student_count ?? 0) > 0 ? ` and its ${pendingDelete.student_count} student(s)` : ''} to the Recycle Bin. You can restore ${ (pendingDelete.student_count ?? 0) > 0 ? 'them' : 'it' } within 30 days.`
            : ''
        }
        confirmLabel="Delete class"
        tone="danger"
        onConfirm={() => {
          const c = pendingDelete;
          setPendingDelete(null);
          if (c) remove(c);
        }}
        onCancel={() => setPendingDelete(null)}
      />

      {showForm && (
        <ClassForm
          initial={editing}
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false);
            push('success', editing ? 'Class updated.' : 'Class created.');
            load();
          }}
        />
      )}
      {view}
    </div>
  );
}

function ClassCard({
  c,
  query,
  onEdit,
  onDelete,
  onChanged,
  push,
}: {
  c: ClassItem;
  query?: string;
  onEdit: () => void;
  onDelete: () => void;
  onChanged: () => void;
  push: (kind: 'success' | 'error', text: string) => void;
}) {
  const [link, setLink] = useState<string | null>(c.attendance_link ?? null);
  const [busy, setBusy] = useState(false);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [confirmKind, setConfirmKind] = useState<'regen' | 'revoke' | 'unlock' | null>(null);
  // Attendance code (2026-12-03): per-class, admin-set, digits only,
  // minimum 4 digits, no maximum length. Kept in card-local state so
  // the code value itself never lives in the shared class list.
  const [codeSet, setCodeSet] = useState(Boolean(c.attendance_code_set));
  const [showCodeForm, setShowCodeForm] = useState(false);
  const [codeValue, setCodeValue] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeError, setCodeError] = useState('');

  useEffect(() => {
    setCodeSet(Boolean(c.attendance_code_set));
  }, [c.attendance_code_set]);

  const saveCode = async (remove: boolean) => {
    const value = remove ? null : codeValue.trim();
    if (!remove && !/^\d{4,}$/.test(value ?? '')) {
      setCodeError('Min. 4 digits.');
      return;
    }
    setCodeBusy(true);
    setCodeError('');
    try {
      const d = await api<{ attendance_code_set: boolean }>(`/classes/${c.id}/attendance-code`, {
        method: 'PATCH',
        body: { code: value },
      });
      setCodeSet(d.attendance_code_set);
      setShowCodeForm(false);
      setCodeValue('');
      push('success', remove ? 'Attendance code removed — the link opens without a code again.' : 'Attendance code set. Share it with this class teacher only.');
      onChanged();
    } catch (e) {
      setCodeError(errText(e));
    } finally {
      setCodeBusy(false);
    }
  };

  // Fix C (Phase 9): the card used to keep the link only in local state,
  // initialised once from props — after a reload the API never sent the
  // link back, so the card forgot it. The API now returns attendance_link,
  // so sync local state whenever the server value changes.
  useEffect(() => {
    setLink(c.attendance_link ?? null);
  }, [c.attendance_link]);

  const regen = async () => {
    setBusy(true);
    try {
      const d = await api<{ link: string }>(`/classes/${c.id}/attendance-link/regenerate`, { method: 'POST' });
      setLink(d.link);
      push('success', 'New attendance link generated.');
    } catch (e) {
      push('error', errText(e));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    try {
      await api(`/classes/${c.id}/attendance-link/revoke`, { method: 'POST' });
      setLink(null);
      push('success', 'Link revoked.');
      onChanged();
    } catch (e) {
      push('error', errText(e));
    } finally {
      setBusy(false);
    }
  };

  // Fix C (Phase 9): admin unlock was unreachable — the card forgot the
  // submitted state, and no unlock button existed. Unlocks today's
  // submission (attendance_date comes from the server, school-local) so
  // the teacher link can submit again.
  const unlock = async () => {
    if (!c.attendance_date) return;
    setUnlockBusy(true);
    try {
      await api(`/classes/${c.id}/attendance/unlock`, { method: 'PATCH', body: { date: c.attendance_date } });
      push('success', 'Attendance unlocked — the teacher can submit again.');
      onChanged();
    } catch (e) {
      push('error', errText(e));
    } finally {
      setUnlockBusy(false);
    }
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      push('success', 'Link copied.');
    } catch {
      push('error', 'Copy failed — long-press the link to copy it.');
    }
  };

  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-bold text-slate-900">
            Class <HighlightedText text={displayClass(c)} query={query ?? ''} />
          </h2>
          <p className="text-sm text-slate-500">
            <HighlightedText text={c.teacher_name} query={query ?? ''} /> · {c.student_count ?? 0} students
          </p>
        </div>
        {c.submitted_today ? <Badge tone="green">Submitted ✓</Badge> : <Badge tone="amber">Pending today</Badge>}
      </div>

      {c.submitted_today && (
        <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm font-medium text-red-700">
          Absent today: {c.absent_today ?? 0} student{(c.absent_today ?? 0) === 1 ? '' : 's'}
          {(c.leave_today ?? 0) > 0 ? ` · On leave: ${c.leave_today}` : ''}
        </p>
      )}

      {c.submitted_today && !c.attendance_unlocked && (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2">
          <p className="text-sm text-slate-600">Locked — only the admin can reopen it.</p>
          <Button variant="secondary" disabled={unlockBusy} onClick={() => setConfirmKind('unlock')}>
            Unlock
          </Button>
        </div>
      )}

      {c.submitted_today && c.attendance_unlocked && (
        <p className="mt-3 rounded-lg bg-blue-50 px-3 py-2 text-sm font-medium text-blue-700">
          Unlocked — the teacher can submit attendance again today.
        </p>
      )}

      <div className="mt-4 space-y-2 border-t border-slate-100 pt-3">
        <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Teacher attendance link</p>
        {link ? (
          <>
            <p className="break-all rounded-lg bg-slate-50 px-2 py-1 font-mono text-xs text-slate-700">{link}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={copyLink}>Copy</Button>
              <a
                className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#25d366] px-3.5 py-2 text-sm font-medium text-white hover:opacity-90"
                href={`https://wa.me/?text=${encodeURIComponent(`Attendance link for Class ${displayClass(c)}: ${link}`)}`}
                target="_blank"
                rel="noreferrer"
              >
                Share on WhatsApp
              </a>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmKind('regen')}>Regenerate</Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmKind('revoke')}>Revoke</Button>
            </div>
          </>
        ) : c.attendance_link_active ? (
          <>
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              An active link exists, but it was created before this update and can&apos;t be shown.
              <Tooltip text="The link itself was created before links could be shown again. Regenerate to get a link you can copy and share — the old link stops working." />
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setConfirmKind('regen')}>Regenerate link</Button>
              <Button variant="ghost" disabled={busy} onClick={() => setConfirmKind('revoke')}>Revoke</Button>
            </div>
          </>
        ) : (
          <Button variant="secondary" disabled={busy} onClick={() => setConfirmKind('regen')}>
            Generate attendance link
          </Button>
        )}
      </div>

      <div className="mt-4 space-y-2 border-t border-slate-100 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Attendance code</p>
          {codeSet ? <Badge tone="green">Code set</Badge> : <Badge tone="slate">No code</Badge>}
        </div>
        <p className="text-sm text-slate-600">
          {codeSet ? 'Code required to open the link.' : 'No code — link opens freely.'}
          <Tooltip
            text={
              codeSet
                ? 'The teacher must enter this class code every time they open the attendance link. Only share it with this class teacher.'
                : 'No code set — the link opens without a code. Set one so only this class teacher can mark attendance.'
            }
          />
        </p>
        {showCodeForm ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void saveCode(false);
            }}
            className="space-y-2"
          >
            <Field label="New code" tooltip="Digits only, minimum 4 digits, no maximum length.">
              <input
                className={inputCls}
                inputMode="numeric"
                autoComplete="off"
                placeholder="e.g. 4821"
                value={codeValue}
                onChange={(e) => setCodeValue(e.target.value.replace(/\D/g, ''))}
                autoFocus
              />
            </Field>
            {codeError && <p className="text-sm text-red-600">{codeError}</p>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={codeBusy || codeValue.trim().length < 4}>
                {codeBusy ? 'Saving…' : 'Set code'}
              </Button>
              <Button variant="secondary" disabled={codeBusy} onClick={() => { setShowCodeForm(false); setCodeValue(''); setCodeError(''); }}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => { setCodeError(''); setShowCodeForm(true); }}>
              {codeSet ? 'Change code' : 'Set code'}
            </Button>
            {codeSet && (
              <Button variant="ghost" disabled={codeBusy} onClick={() => void saveCode(true)}>
                Remove code
              </Button>
            )}
          </div>
        )}
      </div>
      <ConfirmDialog
        open={confirmKind !== null}
        title={
          confirmKind === 'revoke'
            ? 'Revoke this attendance link?'
            : confirmKind === 'unlock'
              ? `Unlock today's attendance?`
              : 'Generate a new attendance link?'
        }
        message={
          confirmKind === 'revoke'
            ? `Are you sure? This will revoke the attendance link for Class ${displayClass(c)} — teachers will no longer be able to open it.`
            : confirmKind === 'unlock'
              ? `Are you sure? This will unlock today's attendance for Class ${displayClass(c)} — the teacher will be able to submit it again, replacing today's submission.`
              : `Are you sure? This will generate a new attendance link for Class ${displayClass(c)} — the old link will stop working.`
        }
        confirmLabel={
          confirmKind === 'revoke' ? 'Revoke link' : confirmKind === 'unlock' ? 'Unlock attendance' : 'Generate new link'
        }
        tone={confirmKind === 'unlock' ? 'primary' : 'danger'}
        busy={busy || unlockBusy}
        onConfirm={() => {
          const kind = confirmKind;
          setConfirmKind(null);
          if (kind === 'revoke') revoke();
          else if (kind === 'regen') regen();
          else if (kind === 'unlock') unlock();
        }}
        onCancel={() => setConfirmKind(null)}
      />

      <div className="mt-4 flex gap-2 border-t border-slate-100 pt-3">
        <Link to={`/classes/${c.id}`} className="flex-1 rounded-lg bg-brand-700 px-3 py-2 text-center text-sm font-medium text-white hover:bg-brand-900">
          Students & OCR
        </Link>
        <Button variant="secondary" onClick={onEdit}>Edit</Button>
        <Button variant="danger" onClick={onDelete}>Delete</Button>
      </div>
    </Card>
  );
}

/** The API masks phone numbers (+92 3XX XXXX123). A masked value is not a
 * real number — never send it back as an edit; treat it as "unchanged".
 * (Same rule as StudentsPanel.) */
function isMaskedPhone(v: string): boolean {
  return v.includes('X');
}

function ClassForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: ClassItem | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [section, setSection] = useState(initial?.section ?? '');
  const [teacherName, setTeacherName] = useState(initial?.teacher_name ?? '');
  // Fix C (Phase 9): the edit form read initial.teacher_phone, which the API
  // never returns (it returns teacher_phone_masked) — the field always came
  // up empty. Pre-fill from the masked value; it is sent back only if the
  // admin actually changes it to a real number.
  const [teacherPhone, setTeacherPhone] = useState(initial?.teacher_phone_masked ?? initial?.teacher_phone ?? '');
  // Teachers dropdown (2026-12-03): pick a teacher added in the Teachers
  // section instead of retyping the name — selecting one fills the name
  // and phone below (still editable afterwards).
  const [teachers, setTeachers] = useState<StaffItem[]>([]);
  const [teacherSelect, setTeacherSelect] = useState('');
  useEffect(() => {
    let cancelled = false;
    api<{ items: StaffItem[] }>('/staff?role=teacher&limit=100')
      .then((res) => {
        if (cancelled) return;
        const list = res.items ?? [];
        setTeachers(list);
        if (initial?.teacher_name) {
          const match = list.find((t) => t.name === initial.teacher_name);
          if (match) setTeacherSelect(match.id);
        }
      })
      .catch(() => { /* dropdown is a shortcut — the typed fields still work */ });
    return () => { cancelled = true; };
  }, []);
  const pickTeacher = (id: string) => {
    setTeacherSelect(id);
    if (!id) return;
    const t = teachers.find((x) => x.id === id);
    if (!t) return;
    setTeacherName(t.name);
    setTeacherPhone(t.phone ?? t.phone_masked ?? '');
  };
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    setConfirming(true);
  };

  const doSave = async () => {
    setConfirming(false);
    setBusy(true);
    try {
      const body = {
        name: name.trim(),
        // Point 1: section is optional — omit it when blank; the server
        // stores "" and it can be added later from Edit.
        section: section.trim() || undefined,
        teacher_name: teacherName.trim(),
        teacher_phone: teacherPhone.trim() && !isMaskedPhone(teacherPhone.trim()) ? teacherPhone.trim() : undefined,
      };
      if (initial) await api(`/classes/${initial.id}`, { method: 'PATCH', body });
      else await api('/classes', { method: 'POST', body });
      onSaved();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={initial ? `Edit Class ${displayClass(initial)}` : 'Add class'} onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      <form onSubmit={submit} className="space-y-4" autoComplete="off">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Class name">
            <input className={inputCls} required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. 5" autoComplete="off" />
          </Field>
          {/* Point 1: section is OPTIONAL — only class name + teacher name
              are required. Leave blank to add it later from Edit. */}
          <Field label="Section (optional)">
            <input className={inputCls} value={section} onChange={(e) => setSection(e.target.value)} placeholder="e.g. A — leave blank if none" autoComplete="off" />
          </Field>
        </div>
        <Field label="Teacher — pick from Teachers">
          <select className={inputCls} value={teacherSelect} onChange={(e) => pickTeacher(e.target.value)} autoComplete="off">
            <option value="">— Select a teacher —</option>
            {teachers.map((t) => (
              <option key={t.id} value={t.id}>{t.name}{t.subjects.length > 0 ? ` (${t.subjects.join(', ')})` : ''}</option>
            ))}
          </select>
          {teachers.length === 0 && (
            <p className="mt-1 text-xs text-slate-500">
              No teachers added yet — <Link className="font-medium text-brand-700 hover:underline" to="/teachers">add them in Teachers</Link>.
            </p>
          )}
        </Field>
        <Field label="Teacher name">
          <input className={inputCls} required value={teacherName} onChange={(e) => setTeacherName(e.target.value)} placeholder="e.g. Ms. Shazia Parveen" autoComplete="off" />
        </Field>
        <Field label="Teacher phone (optional)" hint="Pakistan format, e.g. 03001234567">
          <input className={inputCls} type="tel" value={teacherPhone} onChange={(e) => setTeacherPhone(e.target.value)} placeholder="03XX XXXXXXX" autoComplete="off" />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save class'}</Button>
        </div>
      </form>
      <ConfirmDialog
        open={confirming}
        title={initial ? `Update Class ${displayClass(initial)}?` : 'Add this class?'}
        message={
          initial
            ? `Are you sure? This will update Class ${displayClass(initial)} to Class ${displayClass({ name: name.trim() || '?', section: section.trim() })} (teacher: ${teacherName.trim() || '—'}).`
            : `Are you sure? This will add a new class: Class ${displayClass({ name: name.trim() || '?', section: section.trim() })} (teacher: ${teacherName.trim() || '—'}).`
        }
        confirmLabel={initial ? 'Update class' : 'Add class'}
        tone="primary"
        busy={busy}
        onConfirm={doSave}
        onCancel={() => setConfirming(false)}
      />
    </Modal>
  );
}

/* ---------- Class detail: students + OCR entry ---------- */

export function ClassDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [cls, setCls] = useState<ClassItem | null>(null);
  const [students, setStudents] = useState<Student[]>([]);
  const [loading, setLoading] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  // 2026-12-03: the whole Students panel used to be replaced by a
  // full-page spinner on EVERY search keystroke (each debounced fetch
  // set listLoading) — the list flashed, focus was lost, and typing
  // felt broken. The panel stays mounted after the first load; the
  // spinner shows only before it, and later loads use the panel's own
  // `searching` indicator (same pattern as Students.tsx `hasLoaded`).
  const [hasLoaded, setHasLoaded] = useState(false);
  const [error, setError] = useState('');
  // Round 5 (F1): same server-side pagination + search + flag filter as
  // the Students page — this detail view used to cap at 200 rows (API
  // clamps to 100) with no pager, so most of a big class was unreachable
  // here too.
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [search, setSearch] = useState('');
  // FINAL REBUILD Point 3: same live-search treatment as Students.tsx —
  // ~200 ms debounce, server `q`, previous request aborted.
  const debouncedSearch = useDebouncedValue(search, LIVE_SEARCH_DEBOUNCE_MS);
  const searchAbort = useRef<AbortController | null>(null);
  const [flagFilter, setFlagFilter] = useState<'all' | 'missing' | 'invalid' | 'duplicate'>('all');

  useEffect(() => () => searchAbort.current?.abort(), []);

  useEffect(() => {
    if (!id) return;
    setLoading(true);
    api<ClassItem>(`/classes/${id}`)
      .then((c) => setCls(c))
      .catch(() => setError('Couldn’t load this class.'))
      .finally(() => setLoading(false));
  }, [id]);

  const loadStudents = useCallback(() => {
    if (!id) return;
    searchAbort.current?.abort();
    const controller = new AbortController();
    searchAbort.current = controller;
    setListLoading(true);
    const params = new URLSearchParams({ page: String(page), limit: '50' });
    if (debouncedSearch.trim()) params.set('q', debouncedSearch.trim());
    if (flagFilter !== 'all') params.set('flag', flagFilter);
    api<PageResult<Student>>(`/classes/${id}/students?${params.toString()}`, { signal: controller.signal })
      .then((d) => {
        setStudents(d.items);
        setTotal(d.total);
        setPages(d.pages);
      })
      .catch((e) => {
        if (isAbortError(e)) return; // superseded by a newer keystroke
        setError('Couldn’t load students.');
      })
      .finally(() => {
        if (searchAbort.current === controller) {
          setListLoading(false);
          setHasLoaded(true);
        }
      });
  }, [id, page, debouncedSearch, flagFilter]);

  useEffect(() => {
    void loadStudents();
  }, [loadStudents]);

  if (loading) return <Spinner label="Loading class…" />;
  if (!cls) return <ErrorBanner message={error || 'Class not found.'} onRetry={() => navigate('/classes')} />;

  return (
    <div className="space-y-5">
      <div>
        <button onClick={() => navigate('/classes')} className="text-sm font-medium text-brand-700 hover:underline">
          ← All classes
        </button>
        <h1 className="mt-1 text-2xl font-bold text-slate-900">Class {displayClass(cls)}</h1>
        <p className="text-sm text-slate-500">
          Teacher: {cls.teacher_name} · {total} student{total === 1 ? '' : 's'}
        </p>
      </div>
      {error && <ErrorBanner message={error} onRetry={loadStudents} />}
      {!hasLoaded ? (
        <Spinner label="Loading students…" />
      ) : (
        <StudentsPanel
          classId={cls.id}
          students={students}
          setStudents={setStudents}
          showOcr
          page={page}
          pages={pages}
          total={total}
          search={search}
          onSearchChange={(q) => { setSearch(q); setPage(1); }}
          searching={listLoading && debouncedSearch.trim() !== ''}
          flagFilter={flagFilter}
          onFlagFilterChange={(f) => { setFlagFilter(f); setPage(1); }}
          onPageChange={setPage}
          onRefresh={loadStudents}
        />
      )}
    </div>
  );
}
