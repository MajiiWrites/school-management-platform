// SMS-app send panel (Messaging Center, 2026-12-03).
//
// The phone's own Messages app is the SMS channel: the admin taps each
// link, the Messages app opens with the parent's number and the message
// pre-filled, and one tap on Send in the Messages app sends it from the
// phone's own SIM. No companion app, no gateway, no per-message charge
// beyond the sender's own mobile plan.
//
// The links are real <a href="sms:..."> anchors (not window.open): the
// browser hands an sms: URI to the Messages app only from a real link
// tap. The panel records each tap as "opened in Messages" — the site
// cannot confirm the send inside the Messages app, so nothing here ever
// says "delivered".
import { useState } from 'react';
import { api, ApiClientError } from '../lib/api';
import { Badge, Button, Card, useToast } from './ui';
import Tooltip from './Tooltip';

export interface SmsLinkItem {
  queue_id: string;
  student: string | null;
  parent_phone_masked: string;
  body: string;
  sms_url: string;
}

export default function SmsSendPanel({
  links,
  onClose,
}: {
  links: SmsLinkItem[];
  onClose?: () => void;
}) {
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const { push } = useToast();

  const recordOpened = async (link: SmsLinkItem) => {
    try {
      await api(`/messages/queue/${link.queue_id}/sms-opened`, { method: 'POST' });
      setOpened((prev) => new Set(prev).add(link.queue_id));
    } catch (e) {
      const msg = e instanceof ApiClientError ? e.message : 'Couldn’t record that the link was opened.';
      setError(msg);
      push('error', msg);
    }
  };

  return (
    <Card className="border-sky-200 bg-sky-50 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Send via SMS app ({links.length})</h2>
          <p className="text-sm text-slate-600">
            Opens your Messages app. “Opened” ≠ delivered.
            <Tooltip text="Tap each link — your phone's Messages app opens with the number and message ready; tap send there and it goes from your SIM. The site records “opened in Messages”, not delivered: it cannot confirm the send inside the Messages app." />
          </p>
        </div>
        {onClose && (
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
        )}
      </div>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      <ul className="mt-4 space-y-3">
        {links.map((link) => {
          const isOpened = opened.has(link.queue_id);
          return (
            <li key={link.queue_id} className="rounded-lg border border-slate-200 bg-white p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-slate-800">
                  {link.student ?? '—'} ·{' '}
                  <span className="font-mono text-xs text-slate-500">{link.parent_phone_masked}</span>
                </p>
                {isOpened ? (
                  <Badge tone="green">Opened in Messages</Badge>
                ) : (
                  <a
                    href={link.sms_url}
                    onClick={() => void recordOpened(link)}
                    className="rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700"
                  >
                    Open in Messages
                  </a>
                )}
              </div>
              <p className="mt-1 text-sm text-slate-600">{link.body}</p>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
