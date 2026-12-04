// Shared student-photo control (2026-12-04, item 6): take or upload a
// photo, compressed client-side (see lib/photo.ts). `value` is
// tri-state: undefined = unchanged (edit mode — the stored photo, if
// any, shows via previewSrc), a data-URL string = new photo, null =
// remove the photo. Optional — a student without a photo is fine.
import { useRef, useState } from 'react';
import { compressPhoto, PHOTO_ACCEPT } from '../lib/photo';

export default function StudentPhotoInput({
  value,
  previewSrc,
  onChange,
  label = 'Photo (optional)',
  alt = 'Student photo',
}: {
  value: string | null | undefined;
  previewSrc?: string;
  onChange: (next: string | null | undefined) => void;
  label?: string;
  /** Alt text for the preview image (2026-12-04 follow-up: reused for
   * teacher photos, where "Student photo" would be wrong). */
  alt?: string;
}) {
  const galleryRef = useRef<HTMLInputElement>(null);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const displaySrc = typeof value === 'string' ? value : value === null ? null : (previewSrc ?? null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      onChange(await compressPhoto(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Couldn’t use this photo.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="mb-1.5 text-sm font-medium text-slate-700">{label}</p>
      <div className="flex items-center gap-3">
        {displaySrc ? (
          <img src={displaySrc} alt={alt} className="h-16 w-16 rounded-full object-cover" />
        ) : (
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-slate-100 text-2xl" aria-hidden>
            📷
          </span>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} className="text-sm font-medium text-brand-700 hover:underline disabled:opacity-50" onClick={() => cameraRef.current?.click()}>
            Take photo
          </button>
          <button type="button" disabled={busy} className="text-sm font-medium text-brand-700 hover:underline disabled:opacity-50" onClick={() => galleryRef.current?.click()}>
            Upload
          </button>
          {displaySrc && (
            <button type="button" disabled={busy} className="text-sm font-medium text-red-600 hover:underline disabled:opacity-50" onClick={() => onChange(null)}>
              Remove
            </button>
          )}
        </div>
      </div>
      {busy && <p className="mt-1 text-xs text-slate-500">Compressing photo…</p>}
      {error && <p className="mt-1 text-sm text-red-600">{error}</p>}
      <input
        ref={cameraRef}
        type="file"
        accept={PHOTO_ACCEPT}
        capture="environment"
        className="hidden"
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      <input
        ref={galleryRef}
        type="file"
        accept={PHOTO_ACCEPT}
        className="hidden"
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </div>
  );
}
