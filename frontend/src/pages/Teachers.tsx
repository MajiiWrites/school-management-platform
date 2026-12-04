// Teachers section (2026-12-03): the school's teachers, backed by the
// same staff records as Staff & payroll (role 'teacher') — one source of
// truth, so payroll and the timetable keep working. Admins add teachers
// manually or from a photo of a teacher list (OCR + editable review),
// edit any field, and delete (blocked while the teacher is on the
// timetable or has payment records, like Staff & payroll).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiClientError } from '../lib/api';
import type { StaffItem } from '../lib/types';
import { Badge, Button, Card, EmptyState, ErrorBanner, Modal, Pager, Spinner, inputCls, useToast } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';
import Tooltip from '../components/Tooltip';
import StaffAvatar, { invalidateStaffPhoto } from '../components/StaffAvatar';
import StudentPhotoInput from '../components/StudentPhotoInput';

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : "Couldn’t load teachers.";
}

function subjectsFromText(text: string): string[] {
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

function validCnic(value: string): boolean {
  if (!value.trim()) return true; // CNIC is optional
  return /^\d{5}-\d{7}-\d{1}$/.test(value.trim()) || /^[1-9]\d{12}$/.test(value.trim());
}

interface PhotoRow {
  name: string;
  phone: string;
  cnic: string;
  subjects: string;
  joining_date: string;
  raw: string;
}

export default function Teachers() {
  const [items, setItems] = useState<StaffItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState<StaffItem | null>(null);
  const [pendingDelete, setPendingDelete] = useState<StaffItem | null>(null);
  const [photoRows, setPhotoRows] = useState<PhotoRow[] | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const { push, view } = useToast();

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api<{ items: StaffItem[]; total: number; page: number; pages: number }>(
        `/staff?role=teacher&limit=20&page=${page}${debouncedSearch ? `&search=${encodeURIComponent(debouncedSearch)}` : ''}`,
      );
      setItems(res.items ?? []);
      setTotal(res.total ?? 0);
      setPage(res.page ?? 1);
      setPages(res.pages ?? 1);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch]);

  useEffect(() => {
    void load();
  }, [load]);

  const remove = async (t: StaffItem) => {
    try {
      const r = await api(`/staff/${t.id}`, { method: 'DELETE' });
      // Clerks: deletes go to the approval queue (202, status pending) —
      // the old toast claimed "deleted" before any approval existed.
      if ((r as { status?: string })?.status === 'pending') push('success', 'Delete submitted for admin approval — nothing was applied yet.');
      else push('success', `${t.name} deleted.`);
      load();
    } catch (e) {
      push('error', errText(e));
    }
  };

  const onPhotoFile = async (file: File) => {
    setPhotoBusy(true);
    setPhotoError('');
    try {
      const form = new FormData();
      form.append('image', file);
      const res = await api<{ rows: Array<{ name: string; phone: string | null; cnic: string | null; subjects: string[]; raw: string }> }>('/staff/photo-parse', {
        method: 'POST',
        body: form,
      });
      const rows = (res.rows ?? []).map((r) => ({
        name: r.name ?? '',
        phone: r.phone ?? '',
        cnic: r.cnic ?? '',
        subjects: (r.subjects ?? []).join(', '),
        joining_date: '',
        raw: r.raw ?? '',
      }));
      if (rows.length === 0) {
        setPhotoError('No teacher rows could be read from this photo. Try a clearer, straight photo of the list, or add teachers manually.');
      }
      setPhotoRows(rows);
    } catch (e) {
      setPhotoError(errText(e));
    } finally {
      setPhotoBusy(false);
    }
  };

  const confirmPhotoRows = async () => {
    if (!photoRows) return;
    const valid = photoRows.filter((r) => r.name.trim());
    let added = 0;
    const failures: string[] = [];
    for (const r of valid) {
      try {
        await api('/staff', {
          method: 'POST',
          body: {
            name: r.name.trim(),
            role: 'teacher',
            phone: r.phone.trim() || undefined,
            cnic: r.cnic.trim() || undefined,
            subjects: subjectsFromText(r.subjects),
            joining_date: r.joining_date.trim() || undefined,
          },
        });
        added += 1;
      } catch (e) {
        failures.push(`${r.name}: ${errText(e)}`);
      }
    }
    setPhotoRows(null);
    if (added > 0) push('success', `${added} teacher(s) added.`);
    if (failures.length > 0) push('error', failures[0]);
    load();
  };

  if (loading && items.length === 0) return <Spinner label="Loading teachers…" />;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900">Teachers</h1>
          <p className="text-sm text-slate-500">
            Add teachers once, then pick them when setting a class.
            <Tooltip text="Teachers added here appear in a dropdown when setting a class, instead of typing the teacher's name again. Teachers also appear in Staff & payroll." />
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) void onPhotoFile(f);
            }}
          />
          <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={photoBusy}>
            {photoBusy ? 'Reading photo…' : 'Add from photo'}
          </Button>
          <Button onClick={() => { setEditing(null); setShowForm(true); }}>Add teacher</Button>
        </div>
      </div>

      {error && <ErrorBanner message={error} />}
      {photoError && <ErrorBanner message={photoError} />}

      {photoRows !== null && (
        <Card className="p-5">
          <h2 className="text-base font-semibold text-slate-900">Review the photo — {photoRows.length} row(s) read</h2>
          <p className="mt-1 text-sm text-slate-500">
            Check every row.
            <Tooltip text="Fix anything the photo reading got wrong. Only rows with a name are added. Nothing is saved until you tap “Add teachers”." />
          </p>
          {photoRows.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No rows to review.</p>
          ) : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-2">Name</th>
                    <th className="px-3 py-2">Number</th>
                    <th className="px-3 py-2">CNIC</th>
                    <th className="px-3 py-2">Subjects</th>
                    <th className="px-3 py-2">Joining date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {photoRows.map((r, i) => (
                    <tr key={i}>
                      <td className="px-3 py-2">
                        <input className={inputCls} value={r.name} onChange={(e) => setPhotoRows(photoRows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} placeholder="Teacher name" autoComplete="off" />
                        {!r.name.trim() && <p className="mt-1 text-xs text-red-600">A name is needed — this row will be skipped.</p>}
                      </td>
                      <td className="px-3 py-2">
                        <input className={inputCls} value={r.phone} onChange={(e) => setPhotoRows(photoRows.map((x, j) => (j === i ? { ...x, phone: e.target.value } : x)))} placeholder="03XX XXXXXXX" autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input className={inputCls} value={r.cnic} onChange={(e) => setPhotoRows(photoRows.map((x, j) => (j === i ? { ...x, cnic: e.target.value } : x)))} placeholder="35202-1234567-1" autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input className={inputCls} value={r.subjects} onChange={(e) => setPhotoRows(photoRows.map((x, j) => (j === i ? { ...x, subjects: e.target.value } : x)))} placeholder="Mathematics, Science" autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input className={inputCls} type="date" value={r.joining_date} onChange={(e) => setPhotoRows(photoRows.map((x, j) => (j === i ? { ...x, joining_date: e.target.value } : x)))} autoComplete="off" />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setPhotoRows(null)}>Cancel</Button>
            <Button onClick={() => void confirmPhotoRows()} disabled={photoRows.filter((r) => r.name.trim()).length === 0}>
              Add {photoRows.filter((r) => r.name.trim()).length} teacher(s)
            </Button>
          </div>
        </Card>
      )}

      <div className="flex flex-wrap gap-2">
        <input
          className={inputCls + ' max-w-xs'}
          value={search}
          onChange={(e) => { setSearch(e.target.value); setPage(1); }}
          placeholder="Search teachers by name…"
          autoComplete="off"
        />
      </div>

      {items.length === 0 ? (
        <EmptyState
          title="No teachers yet"
          body="Add your first teacher — manually, or from a photo of a teacher list. Then pick teachers from a dropdown when you set a class."
          actionLabel="Add teacher"
          onAction={() => { setEditing(null); setShowForm(true); }}
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3">Name</th>
                <th className="px-4 py-3">Number</th>
                <th className="px-4 py-3">CNIC</th>
                <th className="px-4 py-3">Subjects</th>
                <th className="px-4 py-3">Joining date</th>
                <th className="px-4 py-3 text-right">Monthly salary</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {items.map((t) => (
                <tr key={t.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-medium">
                    <span className="flex items-center gap-2.5">
                      <StaffAvatar staffId={t.id} name={t.name} />
                      {t.name}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 font-mono text-xs">{t.phone ?? t.phone_masked ?? '—'}</td>
                  <td className="px-4 py-2.5 font-mono text-xs">{t.cnic ?? t.cnic_masked ?? '—'}</td>
                  <td className="px-4 py-2.5">
                    {t.subjects.length > 0 ? (
                      <span className="flex flex-wrap gap-1">
                        {t.subjects.map((s) => (
                          <Badge key={s} tone="blue">{s}</Badge>
                        ))}
                      </span>
                    ) : '—'}
                  </td>
                  <td className="px-4 py-2.5">{t.joining_date ?? '—'}</td>
                  <td className="px-4 py-2.5 text-right">{t.salary_monthly !== null ? `Rs ${t.salary_monthly.toLocaleString('en-PK')}` : '—'}</td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button variant="secondary" onClick={() => { setEditing(t); setShowForm(true); }}>Edit</Button>
                      <Button variant="danger" onClick={() => setPendingDelete(t)}>Delete</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items.length > 0 && (
        <Pager page={page} pages={pages} total={total} itemLabel="teachers" itemLabelSingular="teacher" onPage={setPage} />
      )}

      {showForm && (
        <TeacherForm
          initial={editing}
          onClose={() => setShowForm(false)}
          onSaved={() => { setShowForm(false); load(); }}
        />
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this teacher?"
        message={
          pendingDelete
            ? `Are you sure? This will delete ${pendingDelete.name} from Teachers (and Staff & payroll). A teacher on the timetable or with payment records cannot be deleted.`
            : ''
        }
        confirmLabel="Delete teacher"
        tone="danger"
        onConfirm={() => {
          const t = pendingDelete;
          setPendingDelete(null);
          if (t) void remove(t);
        }}
        onCancel={() => setPendingDelete(null)}
      />
      {view}
    </div>
  );
}

function TeacherForm({
  initial,
  onClose,
  onSaved,
}: {
  initial: StaffItem | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [phone, setPhone] = useState(initial?.phone ?? initial?.phone_masked ?? '');
  const [email, setEmail] = useState(initial?.email ?? '');
  const [cnic, setCnic] = useState(initial?.cnic ?? initial?.cnic_masked ?? '');
  const [subjects, setSubjects] = useState((initial?.subjects ?? []).join(', '));
  const [joiningDate, setJoiningDate] = useState(initial?.joining_date ?? '');
  // Salary + email were missing from the Teachers form (Staff & payroll
  // had them) — a teacher added here had no salary until someone edited
  // them in the other page (2026-12-03).
  const [salary, setSalary] = useState(initial?.salary_monthly != null ? String(initial.salary_monthly) : '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Teacher photo (2026-12-04 follow-up, item 4): same tri-state as
  // the student photo — undefined = unchanged, string = new
  // compressed photo, null = remove. The list shape carries only
  // has_photo; fetch the single-staff shape once so the form can show
  // the stored photo while editing.
  const [photo, setPhoto] = useState<string | null | undefined>(undefined);
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!initial?.has_photo) return;
    let cancelled = false;
    api<StaffItem>(`/staff/${initial.id}`)
      .then((s) => {
        if (!cancelled) setPhotoPreview(s.photo_url ?? null);
      })
      .catch(() => {
        /* preview stays empty — the photo itself is unaffected */
      });
    return () => {
      cancelled = true;
    };
  }, [initial?.id, initial?.has_photo]);
  const { push } = useToast();

  const isMasked = (v: string) => v.includes('X');

  const doSave = async () => {
    setConfirming(false);
    if (!validCnic(cnic)) {
      setError('CNIC: 13 digits.');
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        name: name.trim(),
        role: 'teacher' as const,
        phone: phone.trim() && !isMasked(phone.trim()) ? phone.trim() : undefined,
        email: email.trim() || undefined,
        cnic: cnic.trim() && !isMasked(cnic.trim()) ? cnic.trim() : undefined,
        subjects: subjectsFromText(subjects),
        joining_date: joiningDate.trim() || undefined,
        salary_monthly: salary.trim() ? Number(salary.trim()) : null,
      };
      if (photo !== undefined) body.photo_url = photo ?? '';
      let res: unknown;
      if (initial) res = await api(`/staff/${initial.id}`, { method: 'PATCH', body });
      else res = await api('/staff', { method: 'POST', body });
      if (photo !== undefined && initial) invalidateStaffPhoto(initial.id);
      // Clerks: the save is queued for admin approval (202) — say so
      // instead of claiming the teacher was added/updated (Staff.tsx
      // already toasts this way; Teachers.tsx did not).
      if ((res as { status?: string })?.status === 'pending') push('success', 'Submitted for admin approval — nothing was applied yet.');
      else push('success', initial ? 'Teacher updated.' : 'Teacher added.');
      onSaved();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={initial ? `Edit ${initial.name}` : 'Add teacher'} onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      <form
        className="space-y-4"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          setError('');
          setConfirming(true);
        }}
      >
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Name</label>
          <input className={inputCls} required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Ahmed Raza" autoComplete="off" />
        </div>
        <StudentPhotoInput value={photo} previewSrc={photoPreview ?? undefined} onChange={setPhoto} label="Photo (optional)" alt="Teacher photo" />
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Number (optional)</label>
          <input className={inputCls} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="03XX XXXXXXX" autoComplete="off" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Email (optional)</label>
          <input className={inputCls} type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="teacher@example.com" autoComplete="off" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Monthly salary — PKR (optional)
            <Tooltip text="Used by Staff & payroll for salary slips. Leave blank if not fixed yet." />
          </label>
          <input className={inputCls} type="number" min={0} step={1} value={salary} onChange={(e) => setSalary(e.target.value)} placeholder="60000" autoComplete="off" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">CNIC (optional)</label>
          <input className={inputCls} value={cnic} onChange={(e) => setCnic(e.target.value)} placeholder="35202-1234567-1" autoComplete="off" />
          <p className="mt-1 text-xs text-slate-500">13 digits. Masked numbers are left unchanged.</p>
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Special subjects (optional)
            <Tooltip text="One teacher can teach more than one subject — list them all, separated by commas." />
          </label>
          <input className={inputCls} value={subjects} onChange={(e) => setSubjects(e.target.value)} placeholder="Mathematics, Science — separate with commas" autoComplete="off" />
        </div>
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700">Joining date (optional)</label>
          <input className={inputCls} type="date" value={joiningDate} onChange={(e) => setJoiningDate(e.target.value)} autoComplete="off" />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save teacher'}</Button>
        </div>
      </form>
      <ConfirmDialog
        open={confirming}
        title={initial ? `Update ${initial.name}?` : 'Add this teacher?'}
        message={initial ? `Are you sure? This will update ${initial.name}.` : `Are you sure? This will add ${name.trim() || 'this teacher'} to Teachers.`}
        confirmLabel={initial ? 'Update teacher' : 'Add teacher'}
        tone="primary"
        busy={busy}
        onConfirm={() => void doSave()}
        onCancel={() => setConfirming(false)}
      />
    </Modal>
  );
}
