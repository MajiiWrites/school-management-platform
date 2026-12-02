// Per-page browser title + description for public pages (19-point site
// checklist item 9, 2026-12-02). index.html carries the homepage title
// and description; this hook swaps them while a public page is mounted
// and restores the previous values on unmount (SPA navigation).
import { useEffect } from 'react';

export function usePageMeta(title: string, description: string) {
  useEffect(() => {
    const prevTitle = document.title;
    const meta = document.querySelector('meta[name="description"]');
    const prevDescription = meta?.getAttribute('content') ?? null;
    document.title = title;
    if (meta) meta.setAttribute('content', description);
    return () => {
      document.title = prevTitle;
      if (meta && prevDescription !== null) {
        meta.setAttribute('content', prevDescription);
      }
    };
  }, [title, description]);
}
