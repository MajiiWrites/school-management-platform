// Student avatar (2026-12-04, item 6): shows the student's photo from
// GET /students/:id/photo. A plain <img src> cannot send the Bearer
// token, so the bytes are fetched with the token and shown via an
// object URL, cached per student for the page lifetime. Any failure
// (no photo, expired token, offline) falls back to initials — the
// avatar is decorative and must never break the list.
import { useEffect, useState } from 'react';
import { API_BASE, getAccessToken } from '../lib/api';

const urlCache = new Map<string, string>();
const failedCache = new Set<string>();

/** Drop a student's cached photo bytes (after the photo is replaced or
 * removed) so the avatar refetches instead of showing stale bytes. */
export function invalidateStudentPhoto(studentId: string): void {
  const url = urlCache.get(studentId);
  if (url) URL.revokeObjectURL(url);
  urlCache.delete(studentId);
  failedCache.delete(studentId);
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return parts.slice(0, 2).map((w) => w[0] ?? '').join('').toUpperCase() || '?';
}

export default function StudentAvatar({ studentId, name, size = 36 }: { studentId: string; name: string; size?: number }) {
  const [src, setSrc] = useState<string | null>(() => urlCache.get(studentId) ?? null);
  const [failed, setFailed] = useState(() => failedCache.has(studentId));

  useEffect(() => {
    if (src || failed) return;
    let cancelled = false;
    void (async () => {
      try {
        const token = getAccessToken();
        const res = await fetch(`${API_BASE}/students/${studentId}/photo`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error('no photo');
        const blob = await res.blob();
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        urlCache.set(studentId, url);
        setSrc(url);
      } catch {
        if (!cancelled) {
          failedCache.add(studentId);
          setFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [studentId, src, failed]);

  if (!src || failed) {
    return (
      <span
        className="flex shrink-0 items-center justify-center rounded-full bg-slate-100 font-semibold text-slate-500"
        style={{ width: size, height: size, fontSize: Math.max(11, size * 0.36) }}
        aria-hidden
      >
        {initialsOf(name)}
      </span>
    );
  }
  return <img src={src} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
}
