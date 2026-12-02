/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { renderHook } from '@testing-library/react';
import { usePageMeta } from '../lib/pageMeta';

describe('usePageMeta', () => {
  it('sets the document title and meta description while mounted, then restores them', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'description');
    meta.setAttribute('content', 'home description');
    document.head.appendChild(meta);
    document.title = 'home title';

    const { unmount } = renderHook(() =>
      usePageMeta('Log in — آسان تعلیم', 'Log in to your school account.'),
    );
    expect(document.title).toBe('Log in — آسان تعلیم');
    expect(meta.getAttribute('content')).toBe('Log in to your school account.');

    unmount();
    expect(document.title).toBe('home title');
    expect(meta.getAttribute('content')).toBe('home description');
    meta.remove();
  });
});
