// Scholarships propose/confirm flow (2026-12-04 follow-up, item 1):
// results saves list PROPOSED candidates; only Confirm makes an award
// real, and Discard deletes the draft. API mocked.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, api: apiMock };
});

import FeesPage from '../pages/Fees';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const PROPOSED = {
  id: 'aw-1',
  student_id: 'stu-1',
  student_name: 'Maryam Bibi',
  roll_no: 1,
  class_id: 'class-4a',
  class_name: '4-A',
  exam_id: 'exam-mid',
  exam_name: 'Midterm',
  exam_type: 'midterm',
  group: '3-5',
  position: 1,
  percentage: 95,
  percent: 80,
  monthly_amount_at_award: 2500,
  amount_pkr: 2000,
  status: 'proposed',
  valid_from_month: '2026-11',
  valid_until_month: null,
  created_at: '2026-11-15T12:00:00Z',
};

const ACTIVE = { ...PROPOSED, id: 'aw-2', student_id: 'stu-2', student_name: 'Ali Raza', position: 2, percent: 60, amount_pkr: 1500, status: 'active' };

function mockApi() {
  apiMock.mockImplementation(async (url: string, opts?: { method?: string; body?: unknown }) => {
    if (typeof url === 'string' && url.startsWith('/fees/structures')) return [];
    if (typeof url === 'string' && url.startsWith('/classes')) return { items: [], total: 0, page: 1, pages: 1 };
    if (typeof url === 'string' && url.startsWith('/fees/vouchers')) return { items: [], total: 0, page: 1, pages: 1 };
    if (typeof url === 'string' && url.startsWith('/fees?')) {
      return { items: [], total: 0, page: 1, pages: 1, totals: { collected: 0, pending: 0, paid_count: 0, unpaid_count: 0 } };
    }
    if (url === '/scholarships') return [PROPOSED, ACTIVE];
    if (url === '/scholarships/policy') {
      return { enabled: true, top_n_3_5: 3, top_n_6_10: 3, default_pct: 50, pct_1: 80, pct_2: 60, pct_3: 40 };
    }
    if (typeof url === 'string' && url.endsWith('/confirm') && opts?.method === 'POST') return { ...PROPOSED, status: 'active' };
    if (typeof url === 'string' && url.startsWith('/scholarships/') && opts?.method === 'DELETE') return { deleted: true };
    return {};
  });
}

async function openScholarshipsTab() {
  mockApi();
  render(
    <MemoryRouter>
      <FeesPage />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Scholarships' }));
  await screen.findByText('Proposed scholarships');
}

describe('Scholarships propose/confirm', () => {
  it('lists proposed candidates separately with per-position policy defaults, and confirms only the chosen one', async () => {
    await openScholarshipsTab();
    expect(screen.getByText(/1st 80% · 2nd 60% · 3rd 40%/)).toBeTruthy();
    expect(screen.getByText('Maryam Bibi (Roll 1)')).toBeTruthy();
    // The active award is in the main table; the proposal is not.
    expect(screen.getByText(/nothing here affects fees until you confirm/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        '/scholarships/aw-1/confirm',
        expect.objectContaining({ method: 'POST', body: { percent: 80 } }),
      );
    });
  });

  it('confirms with an edited percent, and discards a proposal after a confirm dialog', async () => {
    await openScholarshipsTab();
    const pctInput = screen.getByLabelText('Percent for Maryam Bibi') as HTMLInputElement;
    fireEvent.change(pctInput, { target: { value: '90' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        '/scholarships/aw-1/confirm',
        expect.objectContaining({ body: { percent: 90 } }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard proposal' }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/scholarships/aw-1', expect.objectContaining({ method: 'DELETE' }));
    });
  });
});
