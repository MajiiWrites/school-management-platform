// Teachers section frontend tests (2026-12-03): list, add/edit form
// (CNIC + multi-subject), delete, and photo-review flow. API mocked.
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

import Teachers from '../pages/Teachers';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const TEACHER = {
  id: 't-1',
  name: 'Ahmed Raza',
  role: 'teacher',
  phone_masked: '+92 3XX XXXX567',
  phone: '+923001234567',
  email: null,
  cnic: '35202-1234567-1',
  cnic_masked: '35202-XXXXXXX-1',
  joining_date: '2026-01-15',
  subjects: ['Mathematics', 'Science'],
  salary_monthly: null,
};

function mockList() {
  apiMock.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.startsWith('/staff?role=teacher')) {
      return { items: [TEACHER], total: 1, page: 1, pages: 1 };
    }
    return {};
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Teachers />
    </MemoryRouter>,
  );
}

describe('Teachers page', () => {
  it('lists teachers with number, CNIC, subjects and joining date', async () => {
    mockList();
    renderPage();
    expect(await screen.findByText('Ahmed Raza')).toBeTruthy();
    expect(screen.getByText('+923001234567')).toBeTruthy();
    expect(screen.getByText('35202-1234567-1')).toBeTruthy();
    expect(screen.getByText('Mathematics')).toBeTruthy();
    expect(screen.getByText('2026-01-15')).toBeTruthy();
  });

  it('adds a teacher with CNIC and multiple subjects', async () => {
    mockList();
    const posts: Array<unknown> = [];
    apiMock.mockImplementation(async (url: string, opts?: { body?: unknown }) => {
      if (typeof url === 'string' && url.startsWith('/staff?role=teacher')) {
        return { items: [TEACHER], total: 1, page: 1, pages: 1 };
      }
      if (url === '/staff') {
        posts.push(opts?.body);
        return { id: 't-2' };
      }
      return {};
    });
    renderPage();
    await screen.findByText('Ahmed Raza');
    fireEvent.click(screen.getByText('Add teacher'));
    fireEvent.change(screen.getByPlaceholderText('e.g. Ahmed Raza'), { target: { value: 'Sana Malik' } });
    fireEvent.change(screen.getByPlaceholderText('35202-1234567-1'), { target: { value: '35202-7654321-9' } });
    fireEvent.change(screen.getByPlaceholderText('Mathematics, Science — separate with commas'), {
      target: { value: 'English, Urdu' },
    });
    fireEvent.click(screen.getByText('Save teacher'));
    // Confirm dialog.
    const confirms = screen.getAllByText('Add teacher');
    fireEvent.click(confirms[confirms.length - 1]);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({
      name: 'Sana Malik',
      role: 'teacher',
      cnic: '35202-7654321-9',
      subjects: ['English', 'Urdu'],
    });
  });

  it('shows photo rows for review and adds them on confirm', async () => {
    mockList();
    const posts: Array<unknown> = [];
    apiMock.mockImplementation(async (url: string, opts?: { body?: unknown }) => {
      if (typeof url === 'string' && url.startsWith('/staff?role=teacher')) {
        return { items: [TEACHER], total: 1, page: 1, pages: 1 };
      }
      if (url === '/staff/photo-parse') {
        return {
          rows: [
            { name: 'Bilal Hussain', phone: '+923027654321', cnic: '35202-1111111-1', subjects: ['Science'], raw: 'Bilal Hussain 0302 7654321 Science' },
          ],
        };
      }
      if (url === '/staff') {
        posts.push(opts?.body);
        return { id: 't-3' };
      }
      return {};
    });
    renderPage();
    await screen.findByText('Ahmed Raza');
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(['fake'], 'list.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText(/Review the photo/)).toBeTruthy();
    expect(screen.getByDisplayValue('Bilal Hussain')).toBeTruthy();
    fireEvent.click(screen.getByText('Add 1 teacher(s)'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ name: 'Bilal Hussain', role: 'teacher', subjects: ['Science'] });
  });
});
