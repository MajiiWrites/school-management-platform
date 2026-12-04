// Poster templates + custom design (2026-12-04 follow-up, item 3):
// starters render, a custom image renders as a photo zone with the
// text shifted down, an accent colour recolours the poster, and
// editing after template selection changes the output. The image cap
// itself is enforced by the backend (assertPosterImage) and by
// compressPhoto client-side; here the renderer contract is pinned.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, api: apiMock };
});

import PostersPage, { POSTER_STARTERS, buildPosterSvg } from '../pages/Posters';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const IMG = 'data:image/jpeg;base64,' + 'A'.repeat(40);

describe('buildPosterSvg custom design', () => {
  it('renders every starter template', () => {
    expect(POSTER_STARTERS).toHaveLength(4);
    for (const s of POSTER_STARTERS) {
      const svg = buildPosterSvg({ schoolName: 'Demo School', title: s.title, body: s.body, template: s.template, size: '4:5' });
      expect(svg).toContain(s.title);
      expect(svg).toContain('Demo School');
    }
    expect(POSTER_STARTERS.map((s) => s.template).sort()).toEqual(['admission', 'announcement', 'event', 'result']);
  });

  it('renders a custom image zone and shifts the title below it', () => {
    const plain = buildPosterSvg({ schoolName: 'S', title: 'T', body: 'B', template: 'result', size: '4:5' });
    const withImage = buildPosterSvg({ schoolName: 'S', title: 'T', body: 'B', template: 'result', size: '4:5', imageUrl: IMG });
    expect(plain).not.toContain('<image href="data:image/jpeg');
    expect(withImage).toContain(`<image href="${IMG}"`);
    const titleY = (svg: string) => Number(/<text[^>]*y="(\d+)"[^>]*>T<\/text>/.exec(svg)?.[1]);
    expect(titleY(withImage)).toBeGreaterThan(titleY(plain));
  });

  it('an accent colour recolours band, rule and title; editing after selection changes output', () => {
    const base = buildPosterSvg({ schoolName: 'S', title: 'Old', body: 'B', template: 'announcement', size: '4:5' });
    expect(base).toContain('fill="#14532d"');
    const accented = buildPosterSvg({ schoolName: 'S', title: 'Old', body: 'B', template: 'announcement', size: '4:5', accentColor: '#1d4ed8' });
    expect(accented).toContain('fill="#1d4ed8"');
    expect(accented).not.toContain('fill="#14532d"');
    const edited = buildPosterSvg({ schoolName: 'S', title: 'New title', body: 'B', template: 'announcement', size: '4:5' });
    expect(edited).toContain('New title');
    expect(edited).not.toContain('>Old<');
  });

  it('escapes text so a title cannot break the SVG', () => {
    const svg = buildPosterSvg({ schoolName: 'S', title: 'A <b> & "Q"', body: 'B', template: 'event', size: '1:1' });
    expect(svg).toContain('A &lt;b&gt; &amp; &quot;Q&quot;');
    expect(svg).not.toContain('<b>');
  });
});

describe('Posters gallery', () => {
  it('picking a template fills the editor and editing changes the preview', async () => {
    apiMock.mockImplementation(async (url: string) => {
      if (url === '/posters') return [];
      if (url === '/settings') return { school_name: 'Demo School', gemini_configured: false };
      return {};
    });
    render(
      <MemoryRouter>
        <PostersPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Start from a template')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Result \/ topper/ }));
    const titleInput = (await screen.findByDisplayValue('Our Topper')) as HTMLInputElement;
    expect(titleInput.value).toBe('Our Topper');
    // Custom design controls are present and nothing is locked.
    expect(screen.getByText('Custom design')).toBeTruthy();
    expect(document.querySelector('input[type="color"]')).toBeTruthy();
    fireEvent.change(titleInput, { target: { value: 'Topper: Maryam Bibi' } });
    const preview = document.querySelectorAll('svg');
    expect(Array.from(preview).some((s) => s.textContent?.includes('Topper: Maryam Bibi'))).toBe(true);
  });
});
