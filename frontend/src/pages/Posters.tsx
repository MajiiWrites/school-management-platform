// AI Poster / Ad page (2026-12-04, item 5).
//
// The poster is rendered LOCALLY: an SVG built here from the school name
// + the admin's text, rasterised to PNG on a canvas for download/share.
// No image model is ever called (Gemini image generation has no
// free-tier quota). The Gemini TEXT API is used only for the optional
// "Polish with AI" step, server-side, and only when a key is connected
// (Settings shows status only). Without a key the page still makes
// posters — only polish is unavailable.
//
// Canvas safety: the SVG embeds the school logo ONLY when it is a
// data: URL (the logo precedent). An https logo would taint the canvas
// and break PNG export, so it is left out of the poster image.
// Typography in the PNG uses the device's own fonts (canvas-drawn SVG
// cannot load webfonts): the school name prefers a Nastaliq/Naskh
// serif stack, falling back to the system serif.

import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiClientError, api } from '../lib/api';
import { compressPhoto, PHOTO_ACCEPT } from '../lib/photo';
import type { SchoolSettings } from '../lib/types';
import { downloadBlob } from '../lib/utils';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, inputCls, Spinner, useToast } from '../components/ui';
import ConfirmDialog from '../components/ConfirmDialog';

export type PosterTemplate = 'announcement' | 'admission' | 'event' | 'result';
export type PosterSize = '4:5' | '1:1';

export interface PosterRow {
  id: string;
  title: string;
  body: string;
  design: { template: PosterTemplate; size: PosterSize; accentColor?: string; imageUrl?: string; original?: { title: string; body: string }; history?: Array<{ title: string; body: string }> };
  polished: boolean;
  source_announcement_id: string | null;
  created_at: string;
  updated_at: string;
}

const POSTER_DIMS: Record<PosterSize, { w: number; h: number }> = {
  '4:5': { w: 1080, h: 1350 },
  '1:1': { w: 1080, h: 1080 },
};

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : 'Couldn’t load or save posters.';
}

const TEMPLATE_COLORS: Record<PosterTemplate, { band: string; rule: string; title: string }> = {
  announcement: { band: '#14532d', rule: '#f59e0b', title: '#14532d' },
  admission: { band: '#b45309', rule: '#14532d', title: '#92400e' },
  event: { band: '#1e3a5f', rule: '#f59e0b', title: '#1e3a5f' },
  result: { band: '#7c2d12', rule: '#f59e0b', title: '#7c2d12' },
};

/** Free starter templates (2026-12-04 follow-up, item 3). Starting
 * points only: picking one fills the editor and everything stays
 * editable — the template never locks the design. */
export const POSTER_STARTERS: Array<{ template: PosterTemplate; label: string; blurb: string; title: string; body: string }> = [
  { template: 'admission', label: 'Admission open', blurb: 'New admissions for the next session', title: 'Admissions Open', body: 'Admissions are open for Classes 1 to 5.\nVisit the school office with the birth certificate.' },
  { template: 'result', label: 'Result / topper', blurb: 'Announce a topper or exam result', title: 'Our Topper', body: 'Congratulations to our topper!\nResult: 274 out of 300 marks.' },
  { template: 'event', label: 'School event', blurb: 'A function, sports day or parent meeting', title: 'Annual Function', body: 'All parents are invited.\nSaturday, 9:00 AM at the school ground.' },
  { template: 'announcement', label: 'Announcement', blurb: 'A general notice for parents', title: 'Important Notice', body: 'The school will remain closed tomorrow.\nClasses resume the day after.' },
];

function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function hasRtl(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

/** Greedy word wrap on an estimated char width (canvas-drawn SVG has
 * no text measurement). Long words that exceed the width alone stay on
 * their own line rather than overflowing. */
function wrapText(text: string, maxWidth: number, fontSize: number, factor = 0.5): string[] {
  const lines: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let line = '';
    for (const w of words) {
      const trial = line ? `${line} ${w}` : w;
      if (trial.length * fontSize * factor <= maxWidth || !line) {
        line = trial;
      } else {
        lines.push(line);
        line = w;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

/** Build the poster SVG. All text is XML-escaped by construction.
 * accentColor (custom mode) replaces the template palette wholesale:
 * band, rule and title all take the accent. imageUrl (custom mode) is
 * a compressed data URL drawn as a full-width photo zone below the
 * band; title/body shift down so nothing overlaps. */
export function buildPosterSvg(input: {
  schoolName: string;
  logoUrl?: string;
  title: string;
  body: string;
  template: PosterTemplate;
  size: PosterSize;
  accentColor?: string;
  imageUrl?: string;
}): string {
  const { w, h } = POSTER_DIMS[input.size];
  const colors = TEMPLATE_COLORS[input.template];
  const band = input.accentColor ?? colors.band;
  const rule = input.accentColor ?? colors.rule;
  const titleColor = input.accentColor ?? colors.title;
  const bandH = input.size === '4:5' ? 380 : 300;
  const hasLogo = Boolean(input.logoUrl?.startsWith('data:image/'));
  const hasImage = Boolean(input.imageUrl?.startsWith('data:image/'));
  const imgH = hasImage ? 360 : 0;
  const cx = w / 2;

  const nameLines = wrapText(input.schoolName || 'School', w - 160, 62, 0.56).slice(0, 2);
  const nameStartY = hasLogo ? bandH - 150 : bandH - 190;
  const nameSvg = nameLines
    .map(
      (line, i) =>
        `<text x="${cx}" y="${nameStartY + i * 74}" text-anchor="middle" font-family="'Noto Nastaliq Urdu','Noto Naskh Arabic',Georgia,'Times New Roman',serif" font-size="62" font-weight="bold" letter-spacing="1" fill="#ffffff"${hasRtl(line) ? ' direction="rtl"' : ''}>${escapeXml(line)}</text>`,
    )
    .join('');

  const titleLines = wrapText(input.title, w - 200, 86).slice(0, 3);
  const bodyLines = wrapText(input.body, w - 220, 44).slice(0, 10);
  const titleStartY = bandH + imgH + 150;
  const titleSvg = titleLines
    .map(
      (line, i) =>
        `<text x="${cx}" y="${titleStartY + i * 102}" text-anchor="middle" font-family="system-ui,'Segoe UI',Arial,sans-serif" font-size="86" font-weight="800" fill="${titleColor}"${hasRtl(line) ? ' direction="rtl"' : ''}>${escapeXml(line)}</text>`,
    )
    .join('');
  const bodyStartY = titleStartY + titleLines.length * 102 + 30;
  const bodySvg = bodyLines
    .map(
      (line, i) =>
        `<text x="${cx}" y="${bodyStartY + i * 64}" text-anchor="middle" font-family="system-ui,'Segoe UI',Arial,sans-serif" font-size="44" fill="#334155"${hasRtl(line) ? ' direction="rtl"' : ''}>${escapeXml(line)}</text>`,
    )
    .join('');

  const logoSvg = hasLogo
    ? `<defs><clipPath id="logoClip"><circle cx="${cx}" cy="104" r="72"/></clipPath></defs>` +
      `<image href="${escapeXml(input.logoUrl!)}" x="${cx - 72}" y="32" width="144" height="144" clip-path="url(#logoClip)" preserveAspectRatio="xMidYMid slice"/>`
    : '';

  // Photo zone: no clipPath (ids would collide when several SVGs share
  // a page); the <image> viewport itself crops with slice.
  const imageSvg = hasImage
    ? `<image href="${escapeXml(input.imageUrl!)}" x="0" y="${bandH + 6}" width="${w}" height="${imgH - 6}" preserveAspectRatio="xMidYMid slice"/>`
    : '';

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="${w}" height="${h}" fill="#f7f5ef"/>` +
    `<rect width="${w}" height="${bandH}" fill="${band}"/>` +
    `<rect y="${bandH}" width="${w}" height="6" fill="${rule}"/>` +
    logoSvg +
    imageSvg +
    nameSvg +
    titleSvg +
    bodySvg +
    `<rect y="${h - 40}" width="${w}" height="6" fill="${rule}"/>` +
    `</svg>`
  );
}

/** Rasterise the poster SVG to a PNG blob at full size (1080 wide). */
export function renderPosterPng(svg: string, size: PosterSize): Promise<Blob> {
  const { w, h } = POSTER_DIMS[size];
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('Canvas is not available.'));
        return;
      }
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Couldn’t make the PNG.'));
      }, 'image/png');
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Couldn’t draw the poster.'));
    };
    img.src = url;
  });
}

function posterFilename(title: string, id?: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `poster-${slug || id || 'school'}.png`;
}

export default function PostersPage() {
  const { push } = useToast();
  const [posters, setPosters] = useState<PosterRow[]>([]);
  const [settings, setSettings] = useState<SchoolSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<PosterRow | null>(null);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [template, setTemplate] = useState<PosterTemplate>('announcement');
  const [size, setSize] = useState<PosterSize>('4:5');
  const [polish, setPolish] = useState(false);
  // Custom design (2026-12-04 follow-up, item 3): an accent colour
  // overriding the template palette, and an optional compressed photo.
  // '' accent = template colours. null image = no photo.
  const [accentColor, setAccentColor] = useState('');
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [deleting, setDeleting] = useState<PosterRow | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const geminiConfigured = settings?.gemini_configured === true;
  const schoolName = settings?.school_name || 'School';
  const logoUrl = settings?.logo_url || undefined;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [p, s] = await Promise.all([api<PosterRow[]>('/posters'), api<SchoolSettings>('/settings')]);
      setPosters(Array.isArray(p) ? p : []);
      setSettings(s);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const openCreate = () => {
    setEditing(null);
    setTitle('');
    setBody('');
    setTemplate('announcement');
    setSize('4:5');
    setPolish(false);
    setAccentColor('');
    setImageUrl(null);
    setCreating(true);
  };

  const openEdit = (p: PosterRow) => {
    setEditing(p);
    setTitle(p.title);
    setBody(p.body);
    setTemplate(p.design.template);
    setSize(p.design.size);
    setPolish(false);
    setAccentColor(p.design.accentColor ?? '');
    setImageUrl(p.design.imageUrl ?? null);
    setCreating(true);
  };

  /** Start from a free template: fills the editor with starter copy —
   * everything stays editable, nothing is saved until Save. */
  const startFromTemplate = (s: (typeof POSTER_STARTERS)[number]) => {
    setEditing(null);
    setTitle(s.title);
    setBody(s.body);
    setTemplate(s.template);
    setSize('4:5');
    setPolish(false);
    setAccentColor('');
    setImageUrl(null);
    setCreating(true);
  };

  const onPhotoFile = async (file: File | undefined) => {
    if (!file) return;
    setPhotoBusy(true);
    try {
      setImageUrl(await compressPhoto(file));
    } catch (e) {
      push('error', e instanceof Error ? e.message : 'Couldn’t use this photo.');
    } finally {
      setPhotoBusy(false);
    }
  };

  const designPayload = () => {
    const design: { template: PosterTemplate; size: PosterSize; accentColor?: string; imageUrl?: string } = { template, size };
    if (accentColor) design.accentColor = accentColor;
    // Editing: '' clears a stored image. Creating: omit when no image.
    if (editing) design.imageUrl = imageUrl ?? '';
    else if (imageUrl) design.imageUrl = imageUrl;
    return design;
  };

  const previewSvg = useMemo(
    () => buildPosterSvg({ schoolName, logoUrl, title: title || 'Your title', body: body || 'Your message', template, size, accentColor: accentColor || undefined, imageUrl: imageUrl ?? undefined }),
    [schoolName, logoUrl, title, body, template, size, accentColor, imageUrl],
  );

  const save = async () => {
    if (!title.trim() || !body.trim()) {
      push('error', 'Add a title and some content first.');
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        const updated = await api<PosterRow>(`/posters/${editing.id}`, {
          method: 'PATCH',
          body: { title: title.trim(), body: body.trim(), design: designPayload() },
        });
        setPosters((list) => list.map((p) => (p.id === updated.id ? updated : p)));
        setEditing(updated);
        push('success', 'Poster saved.');
      } else {
        const created = await api<PosterRow & { polish_failed?: boolean }>('/posters', {
          method: 'POST',
          body: { title: title.trim(), body: body.trim(), design: designPayload(), polish: polish && geminiConfigured },
        });
        if (created.polish_failed) push('error', 'AI polish failed — saved your text as entered.');
        else push('success', 'Poster saved.');
        const row: PosterRow = { ...created };
        delete (row as Partial<PosterRow & { polish_failed?: boolean }>).polish_failed;
        setPosters((list) => [row, ...list]);
        setEditing(row);
      }
    } catch (e) {
      push('error', errText(e));
    } finally {
      setSaving(false);
    }
  };

  const regenerate = async () => {
    if (!editing) return;
    setRegenerating(true);
    try {
      const updated = await api<PosterRow & { polish_failed?: boolean }>(`/posters/${editing.id}/regenerate`, {
        method: 'POST',
        body: { polish: true },
      });
      if (updated.polish_failed) {
        push('error', 'AI polish failed — kept the current text.');
      } else {
        setTitle(updated.title);
        setBody(updated.body);
        setEditing(updated);
        setPosters((list) => list.map((p) => (p.id === updated.id ? updated : p)));
        push('success', 'Poster regenerated.');
      }
    } catch (e) {
      push('error', errText(e));
    } finally {
      setRegenerating(false);
    }
  };

  const download = async (p: { title: string; body: string; design: { template: PosterTemplate; size: PosterSize; accentColor?: string; imageUrl?: string } }, id?: string) => {
    try {
      const svg = buildPosterSvg({ schoolName, logoUrl, title: p.title, body: p.body, template: p.design.template, size: p.design.size, accentColor: p.design.accentColor, imageUrl: p.design.imageUrl });
      const blob = await renderPosterPng(svg, p.design.size);
      downloadBlob(blob, posterFilename(p.title, id));
    } catch (e) {
      push('error', errText(e));
    }
  };

  const share = async (p: PosterRow) => {
    setBusyId(p.id);
    try {
      const svg = buildPosterSvg({ schoolName, logoUrl, title: p.title, body: p.body, template: p.design.template, size: p.design.size, accentColor: p.design.accentColor, imageUrl: p.design.imageUrl });
      const blob = await renderPosterPng(svg, p.design.size);
      const file = new File([blob], posterFilename(p.title, p.id), { type: 'image/png' });
      if (typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ files: [file], title: p.title });
      } else {
        downloadBlob(blob, posterFilename(p.title, p.id));
        push('success', 'Sharing is not available here — the poster was downloaded instead.');
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError') push('error', errText(e));
    } finally {
      setBusyId(null);
    }
  };

  const doDelete = async () => {
    if (!deleting) return;
    try {
      await api(`/posters/${deleting.id}`, { method: 'DELETE' });
      setPosters((list) => list.filter((p) => p.id !== deleting.id));
      if (editing?.id === deleting.id) {
        setEditing(null);
        setCreating(false);
      }
      push('success', 'Poster deleted.');
      setDeleting(null);
    } catch (e) {
      push('error', errText(e));
    }
  };

  if (loading) return <Spinner label="Loading posters…" />;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Posters</h1>
          <p className="mt-1 text-sm text-slate-500">Make a poster with the school name and your message.</p>
        </div>
        <Button onClick={openCreate}>Create post</Button>
      </div>
      {error && <ErrorBanner message={error} />}

      {!geminiConfigured && (
        <Card className="mt-4 border-amber-200 bg-amber-50 p-4">
          <p className="font-medium text-amber-900">Add Gemini key in Settings</p>
          <p className="mt-1 text-sm text-amber-800">
            AI polish needs the Gemini key. You can still make posters — only the polish step needs the key.{' '}
            <a className="font-medium underline" href="/settings">Open Settings</a>
          </p>
        </Card>
      )}

      {!creating && (
        <div className="mt-6">
          <h2 className="text-base font-semibold">Start from a template</h2>
          <p className="mt-1 text-sm text-slate-500">Free starters — pick one and edit everything. No fixed design is forced.</p>
          <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {POSTER_STARTERS.map((s) => (
              <button key={s.template} type="button" onClick={() => startFromTemplate(s)} className="overflow-hidden rounded-xl border border-slate-200 bg-white text-left hover:border-brand-500">
                <div className="[&_svg]:h-auto [&_svg]:w-full">
                  <div
                    dangerouslySetInnerHTML={{
                      __html: buildPosterSvg({ schoolName, logoUrl, title: s.title, body: s.body, template: s.template, size: '4:5' }),
                    }}
                  />
                </div>
                <div className="p-3">
                  <p className="font-medium">{s.label}</p>
                  <p className="mt-0.5 text-xs text-slate-500">{s.blurb}</p>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {creating && (
        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card className="p-4">
            <h2 className="text-base font-semibold">{editing ? 'Edit poster' : 'New poster'}</h2>
            <div className="mt-4 space-y-4">
              <Field label="Title">
                <input className={inputCls} value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} placeholder="Admissions Open" />
              </Field>
              <Field label="Content">
                <textarea className={inputCls} rows={5} value={body} maxLength={2000} onChange={(e) => setBody(e.target.value)} placeholder="Write a short message for parents…" />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Style">
                  <select className={inputCls} value={template} onChange={(e) => setTemplate(e.target.value as PosterTemplate)}>
                    <option value="announcement">Announcement</option>
                    <option value="admission">Admission</option>
                    <option value="event">Event</option>
                    <option value="result">Result / topper</option>
                  </select>
                </Field>
                <Field label="Size">
                  <select className={inputCls} value={size} onChange={(e) => setSize(e.target.value as PosterSize)}>
                    <option value="4:5">Portrait (4:5)</option>
                    <option value="1:1">Square (1:1)</option>
                  </select>
                </Field>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <p className="text-sm font-medium">Custom design</p>
                <p className="mt-0.5 text-xs text-slate-500">Optional — leave empty to use the style colours above. Nothing here is fixed: change it any time.</p>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <Field label="Accent colour">
                    <span className="flex items-center gap-2">
                      <input
                        type="color"
                        className="h-9 w-12 cursor-pointer rounded border border-slate-300 bg-white p-0.5"
                        value={accentColor || TEMPLATE_COLORS[template].band}
                        onChange={(e) => setAccentColor(e.target.value)}
                        aria-label="Accent colour"
                      />
                      {accentColor ? (
                        <button type="button" className="text-sm font-medium text-brand-700 hover:underline" onClick={() => setAccentColor('')}>
                          Use style colours
                        </button>
                      ) : (
                        <span className="text-sm text-slate-500">Style colours</span>
                      )}
                    </span>
                  </Field>
                  <Field label="Photo (optional)">
                    <input
                      type="file"
                      accept={PHOTO_ACCEPT}
                      className={inputCls}
                      disabled={photoBusy}
                      onChange={(e) => void onPhotoFile(e.target.files?.[0])}
                    />
                    <span className="mt-1 block text-xs text-slate-500">E.g. the topper&rsquo;s photo. Compressed to under 200 KB.</span>
                  </Field>
                </div>
                {imageUrl && (
                  <div className="mt-3 flex items-center gap-3">
                    <img src={imageUrl} alt="Poster photo" className="h-16 w-16 rounded-lg object-cover" />
                    <button type="button" className="text-sm font-medium text-red-600 hover:underline" onClick={() => setImageUrl(null)}>
                      Remove photo
                    </button>
                  </div>
                )}
              </div>
              {!editing && (
                <label className="flex items-start gap-2 text-sm text-slate-600">
                  <input type="checkbox" className="mt-0.5" checked={polish} disabled={!geminiConfigured} onChange={(e) => setPolish(e.target.checked)} />
                  <span>
                    Polish with AI
                    {!geminiConfigured && ' (needs the Gemini key — see the note above)'}
                  </span>
                </label>
              )}
              {editing?.polished && <p><Badge tone="green">AI polished</Badge></p>}
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save poster'}</Button>
                {editing && (
                  <Button variant="secondary" onClick={() => void regenerate()} disabled={!geminiConfigured || regenerating}>
                    {regenerating ? 'Regenerating…' : 'Regenerate with AI'}
                  </Button>
                )}
                <Button
                  variant="secondary"
                  onClick={() => void download({ title: title || 'Your title', body: body || 'Your message', design: designPayload() }, editing?.id)}
                >
                  Download PNG
                </Button>
                <Button variant="secondary" onClick={() => setCreating(false)}>Close</Button>
              </div>
            </div>
          </Card>
          <Card className="p-4">
            <h2 className="text-base font-semibold">Preview</h2>
            <div className="mx-auto mt-3 max-w-[420px] overflow-hidden rounded-xl border border-slate-200 [&_svg]:h-auto [&_svg]:w-full">
              <div dangerouslySetInnerHTML={{ __html: previewSvg }} />
            </div>
          </Card>
        </div>
      )}

      <h2 className="mt-6 text-base font-semibold">Saved posters</h2>
      {posters.length === 0 ? (
        <div className="mt-3">
          <EmptyState
            title="No posters yet"
            body="Press “Create post” to make your first poster."
            actionLabel="Create post"
            onAction={openCreate}
          />
        </div>
      ) : (
        <div className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {posters.map((p) => (
            <Card key={p.id} className="overflow-hidden p-0">
              <div className="[&_svg]:h-auto [&_svg]:w-full">
                <div
                  dangerouslySetInnerHTML={{
                    __html: buildPosterSvg({ schoolName, logoUrl, title: p.title, body: p.body, template: p.design.template, size: p.design.size, accentColor: p.design.accentColor, imageUrl: p.design.imageUrl }),
                  }}
                />
              </div>
              <div className="p-3">
                <p className="truncate font-medium">{p.title}</p>
                <p className="mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                  {p.design.template} · {p.design.size}
                  {p.polished && <Badge tone="green">AI polished</Badge>}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="font-medium text-brand-700 hover:underline" onClick={() => openEdit(p)}>Edit</button>
                  <button className="font-medium text-brand-700 hover:underline" onClick={() => void download(p, p.id)}>Download</button>
                  <button className="font-medium text-brand-700 hover:underline" disabled={busyId === p.id} onClick={() => void share(p)}>
                    {busyId === p.id ? 'Sharing…' : 'Share'}
                  </button>
                  <button className="font-medium text-red-600 hover:underline" onClick={() => setDeleting(p)}>Delete</button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={deleting !== null}
        title="Delete this poster?"
        message={deleting ? `“${deleting.title}” will be removed. This cannot be undone.` : ''}
        confirmLabel="Delete poster"
        tone="danger"
        onConfirm={() => void doDelete()}
        onCancel={() => setDeleting(null)}
      />

    </div>
  );
}
