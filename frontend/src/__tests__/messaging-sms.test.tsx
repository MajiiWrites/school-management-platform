// Messaging Center frontend tests (2026-12-03): SMS-app send panel
// (sms: link → record opened, honest "opened" badge). API/fetch mocked.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { apiMock } = vi.hoisted(() => ({
  apiMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, api: apiMock };
});

import SmsSendPanel from '../components/SmsSendPanel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const LINKS = [
  {
    queue_id: 'q-1',
    student: 'Ayesha Khan',
    parent_phone_masked: '+92 3XX XXXX567',
    body: 'Dear Parent, Ayesha Khan was absent today.',
    sms_url: 'sms:+923001234567?body=Dear%20Parent',
  },
  {
    queue_id: 'q-2',
    student: 'Bilal Ahmed',
    parent_phone_masked: '+92 3XX XXXX568',
    body: 'Dear Parent, Bilal Ahmed was absent today.',
    sms_url: 'sms:+923001234568?body=Dear%20Parent',
  },
];

describe('SmsSendPanel', () => {
  it('renders sms: links and records "opened" — never "delivered"', async () => {
    apiMock.mockResolvedValueOnce({ queue: { id: 'q-1', status: 'sent' } });
    render(<SmsSendPanel links={LINKS} />);

    const links = screen.getAllByText('Open in Messages');
    expect(links).toHaveLength(2);
    expect((links[0].closest('a') as HTMLAnchorElement | null)?.getAttribute('href')).toBe(
      'sms:+923001234567?body=Dear%20Parent',
    );
    fireEvent.click(links[0]);

    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith('/messages/queue/q-1/sms-opened', { method: 'POST' }),
    );
    await waitFor(() => expect(screen.getByText('Opened in Messages')).toBeTruthy());
    // The second link is still unopened.
    expect(screen.getAllByText('Open in Messages')).toHaveLength(1);
    expect(screen.queryByText('Delivered')).toBeNull();
  });

  it('explains that opening is recorded as opened, not delivered', () => {
    render(<SmsSendPanel links={LINKS} />);
    expect(screen.getByText(/Opened.*≠ delivered/)).toBeTruthy();
    expect(document.querySelector('button[title*="opened in Messages"]')).toBeTruthy();
  });
});
