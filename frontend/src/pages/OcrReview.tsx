import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, API_BASE, getAccessToken } from '../lib/api';
import type { OcrRow, OcrUpload, Student } from '../lib/types';
import { compressPhoto, PHOTO_ACCEPT } from '../lib/photo';
import { Badge, Button, Card, EmptyState, ErrorBanner, Spinner, useToast } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';
import ImageZoom from '../components/ImageZoom';
import Tooltip from '../components/Tooltip';

function errText(e: unknown): string {
  // Plain Errors carry the real user-facing message (e.g. 'Reading failed
  // on the server — try a clearer photo'); returning a generic string here
  // hid the cause behind a generic fallback (2026-11-07 regression).
  return e instanceof Error ? e.message : 'Couldn’t read this result. Please try again with a clearer photo.';
}

/** Human-readable reason for a "Duplicate?" flag, so the badge explains
 * itself instead of leaving the admin guessing what collides. */
function duplicateLabel(reason?: string | null): string {
  if (reason === 'already_enrolled') return 'Already enrolled — same name, parent name and parent number as an existing student. This row is skipped on save.';
  if (reason === 'duplicate_name') return 'Duplicate? — same name already in this class';
  if (reason === 'duplicate_roll_no') return 'Duplicate? — roll number already used in this class';
  if (reason === 'duplicate_phone') return 'Duplicate? — same parent number already in this class';
  return 'Duplicate? — matches an existing student in this class';
}

export default function OcrReviewPage() {
  const { id: classId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [upload, setUpload] = useState<OcrUpload | null>(null);
  const [rows, setRows] = useState<OcrRow[]>([]);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [confirmingSave, setConfirmingSave] = useState(false);
  const [pendingRemoveRow, setPendingRemoveRow] = useState<number | null>(null);
  // Live progress while an upload runs: the server returns 202 immediately
  // and processes in the background, so the page polls the upload status
  // (reading → review) instead of showing a dead spinner.
  const [stage, setStage] = useState<'uploading' | 'reading' | null>(null);
  const [elapsed, setElapsed] = useState(0);
  // Stops the poll loop if the admin navigates away mid-upload.
  const pollCancelled = useRef(false);
  useEffect(() => () => {
    pollCancelled.current = true;
  }, []);
  const galleryRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  // Per-row student photos (2026-12-04, item 6): one shared pair of
  // inputs; photoRowRef remembers which row the pick belongs to.
  const rowGalleryRef = useRef<HTMLInputElement>(null);
  const rowCameraRef = useRef<HTMLInputElement>(null);
  const photoRowRef = useRef<number | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const { push, view } = useToast();

  // Revoke the object URL when the image changes / the page unmounts.
  useEffect(() => () => {
    if (imageUrl) URL.revokeObjectURL(imageUrl);
  }, [imageUrl]);

  /** Fetch the original photo (authenticated) for the zoomable review view. */
  const loadImage = async (uploadId: string) => {
    try {
      const token = getAccessToken();
      const res = await fetch(`${API_BASE}/ocr-uploads/${uploadId}/image`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) return;
      const blob = await res.blob();
      setImageUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return URL.createObjectURL(blob);
      });
    } catch {
      // The review table still works without the image.
    }
  };

  const doUpload = async (file: File) => {
    if (!classId) return;
    setUploading(true);
    setError('');
    setStage('uploading');
    setElapsed(0);
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    try {
      const form = new FormData();
      form.append('image', file);
      // 202 immediately — the server reads the list in the background.
      const startedRes = await api<{ upload_id: string; status: string }>(`/classes/${classId}/ocr-upload`, {
        method: 'POST',
        body: form,
      });
      const uploadId = startedRes.upload_id;
      // Poll the upload status until the review is ready (or it fails).
      // 5-minute ceiling: on the free tier a cold server + a long list can
      // take a couple of minutes; the row stays 'processing' server-side
      // if we give up, so the admin can simply upload again.
      const deadline = Date.now() + 300_000;
      let data: OcrUpload | null = null;
      let consecutiveErrors = 0;
      while (Date.now() < deadline) {
        if (pollCancelled.current) return; // navigated away — stop polling silently
        let current: OcrUpload;
        try {
          current = await api<OcrUpload>(`/ocr-uploads/${uploadId}`);
          consecutiveErrors = 0;
        } catch {
          // Transient network blip on a phone connection: retry the poll
          // a few times before giving up (the server keeps processing).
          consecutiveErrors++;
          if (consecutiveErrors >= 3) {
            throw new Error('Lost connection while reading — check your network and upload the photo again.');
          }
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        if (current.status === 'review') {
          data = current;
          break;
        }
        if (current.status === 'failed') {
          throw new Error('Reading failed on the server — try a clearer, well-lit photo.');
        }
        setStage('reading');
        await new Promise((r) => setTimeout(r, 2000));
      }
      if (!data) {
        throw new Error('Reading is taking too long — the server may still be working. Wait a minute and upload the photo again.');
      }
      setUpload(data);
      setRows(data.rows);
      void loadImage(data.upload_id);
      // Gated uploads carry zero rows and the retake message in
      // warnings — never announce "0 rows found" as a normal result.
      if (data.gate === 'unreadable') {
        push('error', 'Photo could not be read, retake or upload a clearer one');
      } else {
        push('success', `OCR found ${data.rows.length} rows — review them below before saving.`);
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      window.clearInterval(timer);
      setUploading(false);
      setStage(null);
    }
  };

  const updateRow = (i: number, patch: Partial<OcrRow>) => {
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };

  const removeRow = (i: number) => setRows((rs) => rs.filter((_, j) => j !== i));
  const addRow = () => setRows((rs) => {
    // A hand-added row continues the serial order after the last row.
    const nextRoll = rs.reduce((m, r) => Math.max(m, r.roll_no ?? 0), 0) + 1;
    return [...rs, { name: '', roll_no: nextRoll, duplicate: false }];
  });

  // --- Per-row photos (2026-12-04, item 6, optional) --------------------
  const attachRowPhoto = async (file: File | undefined) => {
    const i = photoRowRef.current;
    if (!file || i === null) return;
    setPhotoBusy(true);
    try {
      const dataUrl = await compressPhoto(file);
      updateRow(i, { photo_url: dataUrl });
    } catch (e) {
      push('error', e instanceof Error ? e.message : 'Couldn’t use this photo.');
    } finally {
      setPhotoBusy(false);
    }
  };

  /** Match a confirmed row to its new student record: rolls are unique
   * per class, so roll + name is exact; name + phone tail is the
   * fallback for rows without a roll. */
  const matchStudentId = (r: OcrRow, students: Student[]): string | null => {
    const nameNorm = r.name.trim().toLowerCase();
    const tail = (p?: string | null) => (p ?? '').replace(/\D/g, '').slice(-10);
    if (r.roll_no != null) {
      const byRoll = students.find((s) => s.roll_no === r.roll_no && s.name.trim().toLowerCase() === nameNorm);
      if (byRoll) return byRoll.id;
    }
    const phoneTail = tail(r.parent_phone);
    if (phoneTail) {
      const byPhone = students.find(
        (s) => s.name.trim().toLowerCase() === nameNorm && tail(s.parent_phone) === phoneTail,
      );
      if (byPhone) return byPhone.id;
    }
    return null;
  };

  /** Second phase of the photo flow: after the rows are confirmed, the
   * confirm response carries no ids, so refetch the class list, match
   * each photo row, and PATCH the photo onto its student. A failure
   * here never un-saves the student — the photo can be added later
   * from the student profile. For a clerk the PATCH goes through the
   * normal approval queue like any other student edit. */
  const saveRowPhotos = async (photoRows: OcrRow[]) => {
    if (!classId || photoRows.length === 0) return;
    try {
      const students: Student[] = [];
      let page = 1;
      for (;;) {
        const res = await api<{ items: Student[]; pages?: number }>(
          `/classes/${classId}/students?page=${page}&limit=200`,
        );
        students.push(...(res.items ?? []));
        if (page >= (res.pages ?? 1) || page >= 10) break;
        page += 1;
      }
      let failed = 0;
      for (const r of photoRows) {
        const id = matchStudentId(r, students);
        if (!id) {
          failed += 1;
          continue;
        }
        try {
          await api(`/students/${id}`, { method: 'PATCH', body: { photo_url: r.photo_url } });
        } catch {
          failed += 1;
        }
      }
      if (failed > 0) {
        push('error', `Photos could not be saved for ${failed} student(s) — add them from the student profile.`);
      }
    } catch {
      push('error', 'Photos could not be saved — add them from the student profile.');
    }
  };

  // Rows the backend flagged as exact duplicates (same name + parent +
  // number) or roll collisions. Same name alone is NOT counted here.
  const duplicates = rows.filter((r) => r.duplicate).length;

  const missingPhoneCount = rows.filter((r) => !r.parent_phone?.trim()).length;

  const confirmSave = () => {
    if (!classId || !upload) return;
    const cleaned = rows.filter((r) => r.name.trim() !== '');
    if (cleaned.length === 0) {
      push('error', 'Add a student name.');
      return;
    }
    setConfirmingSave(true);
  };

  const doSave = async () => {
    if (!classId || !upload) return;
    // Rows with no parent number are saved as "-" (the server treats "-"
    // as "no number": never validated, never encrypted, and the student
    // lands in the Parents → Missing number list; SMS skips them).
    // Only the four confirm fields are sent: the local-only photo_url
    // must never ride along (it would bloat the request past the
    // server's 1MB JSON limit with several photos attached).
    const cleaned = rows
      .filter((r) => r.name.trim() !== '')
      .map((r) => ({
        name: r.name,
        roll_no: r.roll_no ?? null,
        parent_name: r.parent_name ?? null,
        parent_phone: r.parent_phone?.trim() ? r.parent_phone : '-',
      }));
    const photoRows = rows.filter((r) => r.name.trim() !== '' && r.photo_url);
    setConfirmingSave(false);
    setSaving(true);
    try {
      const res = await api<{ saved: number; skipped_duplicates: number; skipped?: Array<{ reason: string }> }>(
        `/classes/${classId}/ocr-upload/${upload.upload_id}/confirm`,
        { method: 'POST', body: { rows: cleaned } },
      );
      // Say WHY rows were skipped: the old toast called every skip a
      // "duplicate", hiding invalid-phone skips (a mistyped number
      // looked like a duplicate enrolment).
      const reasons = (res.skipped ?? []).map((s) => s.reason).filter(Boolean);
      const reasonNote = reasons.length > 0
        ? ` Skipped: ${reasons.slice(0, 2).join('; ')}${reasons.length > 2 ? ` (+${reasons.length - 2} more)` : ''}.`
        : '';
      push('success', `Saved ${res.saved} students (${res.skipped_duplicates} row(s) skipped).${reasonNote}`);
      await saveRowPhotos(photoRows);
      navigate(`/classes/${classId}`);
    } catch (e) {
      push('error', errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <button onClick={() => navigate(`/classes/${classId}`)} className="text-sm font-medium text-brand-700 hover:underline">
          ← Back to class
        </button>
        <h1 className="mt-1 text-2xl font-bold text-slate-900">Upload student list (OCR)</h1>
        <p className="text-sm text-slate-500">
          Photo of the class list.
          <Tooltip text="Take a photo of the handwritten or printed class list. Names and parent phone numbers are read as written on the list — you review and fix everything before anything is saved." />
        </p>
      </div>

      {error && <ErrorBanner message={error} />}

      {upload && upload.gate !== 'unreadable' && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-800" role="alert">
          ⚠️ Review before saving — OCR may contain errors. Nothing is saved until you confirm.
          {missingPhoneCount > 0 && ` ${missingPhoneCount} row(s) have no parent number.`}
          <Tooltip text="Rows with no parent number are shown as —. They appear under Parents → Missing number, and SMS skips them." />
        </div>
      )}

      {upload?.warnings && upload.warnings.length > 0 && (
        <div className="space-y-2">
          {upload.warnings.map((w, i) => (
            <div key={i} className="rounded-lg border border-sky-300 bg-sky-50 px-4 py-3 text-sm text-sky-800" role="alert">
              {w}
            </div>
          ))}
        </div>
      )}

      {!upload && (
        <Card className="p-6 text-center">
          <p className="text-4xl">📷</p>
          <p className="mt-2 font-medium text-slate-800">Choose a photo or scan of the student list</p>
          <p className="mt-1 text-sm text-slate-500">
            Clear, well-lit photos work best.
            <Tooltip text="Roll numbers and parent phone numbers are picked up when present. Tables with Student / Parent / Number columns are read column by column. Names are kept exactly as written on the list — nothing is corrected or re-spelled. Serial numbers (Sr#) are removed from names and only set the order of the rows — roll numbers continue after the class's existing rolls." />
          </p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <Button disabled={uploading} onClick={() => galleryRef.current?.click()}>
              {uploading ? 'Working…' : '📁 Upload from Gallery / Files'}
            </Button>
            <Button disabled={uploading} variant="secondary" onClick={() => cameraRef.current?.click()}>
              📷 Take a Photo
            </Button>
            <input
              ref={galleryRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) doUpload(f);
                e.target.value = '';
              }}
            />
            <input
              ref={cameraRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) doUpload(f);
                e.target.value = '';
              }}
            />
          </div>
          {uploading && (
            <div className="mx-auto mt-4 max-w-sm space-y-2 text-left">
              <Spinner
                label={
                  stage === 'reading'
                    ? 'Reading your list…'
                    : 'Uploading photo…'
                }
              />
              <div className="flex items-center gap-1" aria-label="Upload progress">
                {(['Upload', 'Reading', 'Review'] as const).map((label, i) => {
                  const step = i + 1;
                  const current = stage === 'uploading' ? 1 : stage === 'reading' ? 2 : 1;
                  const done = step < current;
                  const active = step === current;
                  return (
                    <div key={label} className="flex flex-1 flex-col items-center gap-1">
                      <div
                        className={`h-2 w-full rounded-full ${done ? 'bg-brand-600' : active ? 'bg-brand-400' : 'bg-slate-200'}`}
                      />
                      <span className={`text-[10px] ${active ? 'font-semibold text-brand-700' : 'text-slate-500'}`}>{label}</span>
                    </div>
                  );
                })}
              </div>
              <p className="text-center text-xs text-slate-500">
                {elapsed}s elapsed — lists with many students take longer on the first upload while the server wakes up.
              </p>
            </div>
          )}
        </Card>
      )}

      {upload && (
        <>
          {upload.gate === 'unreadable' ? (
            <Card className="p-6 text-center">
              <p className="text-4xl">📷</p>
              <p className="mt-2 font-medium text-slate-800">Photo could not be read, retake or upload a clearer one</p>
              <p className="mt-1 text-sm text-slate-500">Nothing was filled in — try a straighter, brighter retake.</p>
              {imageUrl ? (
                <div className="mx-auto mt-4 max-w-md">
                  <ImageZoom src={imageUrl} alt="Original photo of the student list" />
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-500">Loading the photo…</p>
              )}
              <div className="mt-4 flex justify-center gap-2">
                <Button variant="secondary" onClick={() => { setUpload(null); setRows([]); setImageUrl(null); }}>Upload a different photo</Button>
              </div>
            </Card>
          ) : (
            <>
          <Card className="p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="blue">{rows.length} rows found</Badge>
              {duplicates > 0 && <Badge tone="amber">{duplicates} possible duplicate(s)</Badge>}
              {rows.some((r) => r.confidence !== undefined && r.confidence !== null && r.confidence < 0.7) && (
                <span className="text-xs text-slate-600">Yellow rows were read with low confidence — check them against the photo.</span>
              )}
              <button className="ml-auto text-sm font-medium text-brand-700 hover:underline" onClick={() => setShowRaw((v) => !v)}>
                {showRaw ? 'Hide raw OCR text' : 'Show raw OCR text'}
              </button>
            </div>
            {showRaw && (
              <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 text-xs text-slate-600">
                {upload.raw_text || '(no raw text returned)'}
              </pre>
            )}
          </Card>

          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
            <Card className="p-4">
              <h2 className="text-sm font-semibold text-slate-800">Original photo — zoom in to check a name</h2>
              {imageUrl ? (
                <div className="mt-2">
                  <ImageZoom src={imageUrl} alt="Original photo of the student list" />
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-500">Loading the photo…</p>
              )}
            </Card>

            <div>
          {rows.length === 0 ? (
            <EmptyState
              title="No names extracted"
              body="Try a clearer photo, or add students manually below."
              actionLabel="Add a missing student"
              onAction={addRow}
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
              <table className="w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-3 py-3">#</th>
                    <th className="px-3 py-3">Name</th>
                    <th className="px-3 py-3">Parent name</th>
                    <th className="px-3 py-3">Roll</th>
                    <th className="px-3 py-3">Parent phone</th>
                    <th className="px-3 py-3">Photo</th>
                    <th className="px-3 py-3"></th>
                    <th className="px-3 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map((r, i) => {
                    // Low-confidence rows (vision only, < 0.7) get a
                    // yellow tint + a "Check photo" badge so the admin
                    // verifies them against the photo before saving.
                    const lowConf = r.confidence !== undefined && r.confidence !== null && r.confidence < 0.7;
                    return (
                    <tr key={i} className={r.duplicate ? 'bg-amber-50' : lowConf ? 'bg-yellow-50' : ''}>
                      <td className="px-3 py-2 text-slate-500">{i + 1}</td>
                      <td className="px-3 py-2">
                        <input
                          className="w-full min-w-[180px] rounded border border-slate-300 px-2 py-1 text-sm"
                          value={r.name}
                          title={r.name}
                          onChange={(e) => updateRow(i, { name: e.target.value })}
                          placeholder="Student name" autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          className="w-full min-w-[180px] rounded border border-slate-300 px-2 py-1 text-sm"
                          value={r.parent_name ?? ''}
                          onChange={(e) => updateRow(i, { parent_name: e.target.value || null })}
                          placeholder="Parent name"
                          title="Father/guardian name as written on the list (from an “s/o …” tail or the Parents Name column) — saved as the parent name, not part of the student's name."
                          autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          className="w-16 rounded border border-slate-300 px-2 py-1 text-sm"
                          type="number"
                          min={1}
                          value={r.roll_no ?? ''}
                          onChange={(e) => updateRow(i, { roll_no: e.target.value ? Number(e.target.value) : null })} autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        <input
                          className="w-36 rounded border border-slate-300 px-2 py-1 font-mono text-sm"
                          value={r.parent_phone ?? ''}
                          onChange={(e) => updateRow(i, { parent_phone: e.target.value })}
                          placeholder="— no number"
                          title="Leave blank when the list has no parent number — it is saved as “—”, shows under Parents → Missing number, and SMS skips the student. Never guess a number."
                          autoComplete="off" />
                      </td>
                      <td className="px-3 py-2">
                        {r.photo_url ? (
                          <span className="relative inline-block">
                            <img src={r.photo_url} alt="" className="h-10 w-10 rounded-full object-cover" />
                            <button
                              className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-slate-800 text-[10px] leading-none text-white"
                              title="Remove photo"
                              onClick={() => updateRow(i, { photo_url: null })}
                            >
                              ×
                            </button>
                          </span>
                        ) : (
                          <span className="flex gap-1">
                            <button
                              className="rounded-full border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50"
                              title="Take a photo for this student (optional)"
                              disabled={photoBusy}
                              onClick={() => {
                                photoRowRef.current = i;
                                rowCameraRef.current?.click();
                              }}
                            >
                              📷
                            </button>
                            <button
                              className="rounded-full border border-slate-300 px-2 py-1 text-xs hover:bg-slate-50 disabled:opacity-50"
                              title="Upload a photo for this student (optional)"
                              disabled={photoBusy}
                              onClick={() => {
                                photoRowRef.current = i;
                                rowGalleryRef.current?.click();
                              }}
                            >
                              🖼
                            </button>
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {r.duplicate && (
                          <span title={duplicateLabel(r.duplicate_reason)}>
                            <Badge tone="amber">Duplicate?</Badge>
                          </span>
                        )}
                        {!r.duplicate && lowConf && (
                          <span title="This row was read with low confidence — check it against the photo before saving.">
                            <Badge tone="amber">Check photo</Badge>
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        <button className="text-sm font-medium text-red-600 hover:underline" onClick={() => setPendingRemoveRow(i)}>
                          Remove
                        </button>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={addRow}>+ Add a missing student</Button>
            <Button variant="secondary" onClick={() => { setUpload(null); setRows([]); setImageUrl(null); }}>Upload a different photo</Button>
            <Button disabled={saving} onClick={confirmSave} className="ml-auto">
              {saving ? 'Saving…' : `Confirm & save ${rows.filter((r) => r.name.trim()).length} students`}
            </Button>
          </div>
            </>
          )}
        </>
      )}
      {/* Hidden inputs for per-row student photos (item 6). */}
      <input
        ref={rowCameraRef}
        type="file"
        accept={PHOTO_ACCEPT}
        capture="environment"
        className="hidden"
        onChange={(e) => {
          void attachRowPhoto(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <input
        ref={rowGalleryRef}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={(e) => {
          void attachRowPhoto(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <ConfirmDialog
        open={confirmingSave}
        title="Save these students?"
        message={`Are you sure? This will add ${rows.filter((r) => r.name.trim()).length} student(s) to this class from the OCR draft. Nothing has been saved yet; this is the step that saves them.`}
        confirmLabel={`Save ${rows.filter((r) => r.name.trim()).length} students`}
        tone="primary"
        busy={saving}
        onConfirm={doSave}
        onCancel={() => setConfirmingSave(false)}
      />
      <ConfirmDialog
        open={pendingRemoveRow !== null}
        title="Remove this row?"
        message={pendingRemoveRow !== null && rows[pendingRemoveRow] ? `Are you sure? This will remove the draft row for "${rows[pendingRemoveRow].name || '(no name)'}" — it has not been saved, so this only drops it from the draft.` : ''}
        confirmLabel="Remove row"
        tone="danger"
        onConfirm={() => {
          const i = pendingRemoveRow;
          setPendingRemoveRow(null);
          if (i !== null) removeRow(i);
        }}
        onCancel={() => setPendingRemoveRow(null)}
      />
      {view}
    </div>
  );
}
