// Staff/teacher avatar (2026-12-04 follow-up, item 4): a fork of
// StudentAvatar for GET /staff/:id/photo, kept separate so the
// working student avatar is untouched. A plain <img src> cannot send
// the Bearer token, so the bytes are fetched with the token and shown
// via an object URL, cached per staff member for the page lifetime.
// Any failure (no photo, expired token, offline) falls back to
// initials — the avatar is decorative and must never break the list.
import { useEffect, useState } from 'react';
import { API_BASE, getAccessToken } from '../lib/api';
import { initialsOf } from './StudentAvatar';

const urlCache = new Map<string, string>();
const failedCache = new Set<string>();

/** Drop a staff member's cached photo bytes (after the photo is
 * replaced or removed) so the avatar refetches instead of showing
 * stale bytes. */
export function invalidateStaffPhoto(staffId: string): void {
  const url = urlCache.get(staffId);
  if (url) URL.revokeObjectURL(url);
  urlCache.delete(staffId);
  failedCache.delete(staffId);
}

export default function StaffAvatar({ staffId, name, size = 36 }: { staffId: string; name: string; size?: number }) {
  const [src, setSrc] = useState<string | null>(() => urlCache.get(staffId) ?? null);
  const [failed, setFailed] = useState(() => failedCache.has(staffId));

  useEffect(() => {
    if (src || failed) return;
    let cancelled = false;
    void (async () => {
      try {
        const token = getAccessToken();
        const res = await fetch(`${API_BASE}/staff/${staffId}/photo`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error('no photo');
        const blob = await res.blob();
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        urlCache.set(staffId, url);
        setSrc(url);
      } catch {
        if (!cancelled) {
          failedCache.add(staffId);
          setFailed(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [staffId, src, failed]);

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
