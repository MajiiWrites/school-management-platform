// Result-sheet review gate (2026-12-04, result vision): a gated
// (unreadable) review shows the retake message instead of a table and
// offers no Confirm/Add-row; a normal review shows the table + Confirm.
// API mocked.
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, api: apiMock };
});

import ResultsPage from '../pages/Results';

afterEach(() => {
  vi.clearAllMocks();
});

const CLASS_ITEM = {
  id: 'class-1',
  name: '5',
  section: 'Khan',
  display_name: '5-Khan',
};

let reviewData: Record<string, unknown> = {};

function mockApi() {
  apiMock.mockImplementation(async (url: string, opts?: { method?: string }) => {
    if (url === '/classes') return { items: [CLASS_ITEM], total: 1, page: 1, pages: 1 };
    if (url.startsWith('/exams?')) return { items: [], total: 0, page: 1, pages: 1 };
    if (url.includes('/students?')) return { items: [], total: 0, page: 1, pages: 1 };
    if (url.startsWith('/results?')) return { items: [], total: 0, page: 1, pages: 1 };
    if (url.endsWith('/results/upload') && opts?.method === 'POST') {
      return { result_sheet_id: 'sheet-1', exam_id: 'exam-1', raw_text: '', headings: [], rows: [], engine: 'vision', warnings: [] };
    }
    if (url === '/result-sheets/sheet-1') return reviewData;
    throw new Error(`unexpected api call: ${url}`);
  });
}

const EXAM = { id: 'exam-1', school_id: 's1', name: 'Midterm', type: 'midterm', session_id: null, start_date: null, end_date: null, created_at: '2026-12-04T00:00:00Z' };

function baseReview(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    result_sheet_id: 'sheet-1',
    exam: EXAM,
    class: { id: 'class-1', name: '5', section: 'Khan', display_name: '5-Khan' },
    status: 'review',
    raw_text: '',
    headings: [],
    warnings: [],
    rows: [],
    ...overrides,
  };
}

async function openReview() {
  const { container } = render(
    <MemoryRouter>
      <ResultsPage />
    </MemoryRouter>,
  );
  const examInput = await screen.findByPlaceholderText('e.g. Monthly Test – March');
  fireEvent.change(examInput, { target: { value: 'Midterm' } });
  const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
  expect(fileInput).not.toBeNull();
  fireEvent.change(fileInput, { target: { files: [new File(['x'], 'sheet.png', { type: 'image/png' })] } });
  return container;
}

describe('result review gate', () => {
  it('gated review shows the retake message, no table, no confirm', async () => {
    reviewData = baseReview({
      gate: 'unreadable',
      engine: 'vision',
      warnings: ['Photo could not be read, retake or upload a clearer one'],
    });
    mockApi();
    await openReview();
    // The retake message appears twice: the error toast AND the card
    // itself. The card is pinned by its unique sub-line + button.
    expect(await screen.findAllByText('Photo could not be read, retake or upload a clearer one')).toHaveLength(2);
    expect(screen.getByText('Nothing was filled in — try a straighter, brighter retake.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Upload a different photo' })).toBeTruthy();
    expect(screen.queryByText(/Confirm & save/)).toBeNull();
    expect(screen.queryByText('+ Add row')).toBeNull();
  });

  it('normal vision review shows rows and confirm', async () => {
    reviewData = baseReview({
      engine: 'vision',
      warnings: [],
      rows: [
        {
          roll_no: 1,
          student_name: 'Bilal Ahmed',
          father_name: 'Muhammad Ahmed',
          subject_marks: {},
          obtained_marks: 432,
          total_marks: 500,
          percentage: 86.4,
          grade: 'A',
          position: 3,
          remarks: null,
          extra: {},
          confidence: { student_name: 0.95, obtained_marks: 0.95 },
          flags: [],
          link_preview: { studentId: null, method: null, mismatch: false },
        },
      ],
    });
    mockApi();
    await openReview();
    expect(await screen.findByDisplayValue('Bilal Ahmed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm & save 1 results' })).toBeTruthy();
    expect(screen.queryByText('Photo could not be read, retake or upload a clearer one')).toBeNull();
  });
});
