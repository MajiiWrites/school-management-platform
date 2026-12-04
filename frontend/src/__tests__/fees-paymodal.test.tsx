// PayModal "Pay for" dropdown (2026-12-04): the old chips only offered
// 1/2/3/6/12 months, so a 4- or 5-month payment entered with "This
// month" selected hit the /pay overpayment guard. The dropdown offers
// 1–12 months; N>1 submits to /pay-advance, N=1 keeps /pay + guard
// and shows a one-line hint under the guard error. API mocked.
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

import { ApiClientError } from '../lib/api';
import FeesPage from '../pages/Fees';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const ROW = {
  student_id: 'stu-1',
  student_name: 'Sana Yousaf',
  class_name: 'Matric-',
  month: '2026-12',
  amount_due: 1000,
  amount_paid: 0,
  discount: 0,
  status: 'unpaid' as const,
  arrears: 0,
};

const GUARD_MESSAGE = 'Payment of 4000 + discount 0 exceeds the remaining balance of 1000 PKR';

function mockApi() {
  apiMock.mockImplementation(async (url: string) => {
    if (typeof url === 'string' && url.startsWith('/fees/structures')) return [];
    if (typeof url === 'string' && url.startsWith('/classes')) return { items: [], total: 0, page: 1, pages: 1 };
    if (typeof url === 'string' && url.startsWith('/fees/vouchers')) return { items: [], total: 0, page: 1, pages: 1 };
    if (typeof url === 'string' && url.startsWith('/fees?')) {
      return { items: [ROW], total: 1, page: 1, pages: 1, totals: { collected: 0, pending: 1000, paid_count: 0, unpaid_count: 1 } };
    }
    if (typeof url === 'string' && url.endsWith('/pay')) {
      throw new ApiClientError(400, 'VALIDATION', GUARD_MESSAGE);
    }
    if (typeof url === 'string' && url.endsWith('/pay-advance')) {
      return { receipt_no: 'R-1', payment_group_id: 'g-1' };
    }
    if (typeof url === 'string' && url.includes('/advance-receipts/')) {
      return {
        receipt_no: 'R-1', student_name: 'Sana Yousaf', class_name: 'Matric-', amount_paid: 4000,
        months: [
          { month: '2026-12', amount_paid: 1000, status: 'paid' },
          { month: '2027-01', amount_paid: 1000, status: 'advance' },
          { month: '2027-02', amount_paid: 1000, status: 'advance' },
          { month: '2027-03', amount_paid: 1000, status: 'advance' },
        ],
      };
    }
    if (typeof url === 'string' && url.includes('/receipts/')) {
      return { receipt_no: 'R-1', student_name: 'Sana Yousaf', class_name: 'Matric-', month: '2026-12', amount_due: 1000, discount: 0, amount_paid: 4000 };
    }
    return {};
  });
}

async function openPayModal() {
  mockApi();
  render(
    <MemoryRouter>
      <FeesPage />
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Collect' }));
  await screen.findByText('Mark fee paid — Sana Yousaf');
}

describe('PayModal Pay for dropdown', () => {
  it('renders 12 month options, suggests 4× the monthly amount for 4 months, and submits via /pay-advance', async () => {
    await openPayModal();
    const select = screen.getByLabelText('Pay for') as HTMLSelectElement;
    const options = Array.from(select.querySelectorAll('option'));
    expect(options).toHaveLength(12);
    expect(options.map((o) => o.value)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12']);
    expect(options[0].textContent).toBe('This month');
    expect(options[3].textContent).toBe('4 months');
    expect(options[4].textContent).toBe('5 months');

    fireEvent.change(select, { target: { value: '4' } });
    const amount = screen.getByPlaceholderText('Enter amount received') as HTMLInputElement;
    expect(amount.value).toBe('4000');

    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm payment' }));
    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith(
        '/fees/stu-1/pay-advance',
        expect.objectContaining({ method: 'POST', body: expect.objectContaining({ amount_paid: 4000 }) }),
      );
    });
    expect(apiMock.mock.calls.some(([u]) => typeof u === 'string' && u.endsWith('/pay'))).toBe(false);
  });

  it('keeps the /pay path and guard for 1 month, and hints at raising Pay for', async () => {
    await openPayModal();
    const amount = screen.getByPlaceholderText('Enter amount received') as HTMLInputElement;
    fireEvent.change(amount, { target: { value: '4000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm payment' }));
    await screen.findByText(GUARD_MESSAGE);
    expect(screen.getByText('Paying for several months? Set “Pay for” to more months.')).toBeTruthy();
    expect(apiMock.mock.calls.some(([u]) => typeof u === 'string' && u.endsWith('/pay-advance'))).toBe(false);
  });
});
