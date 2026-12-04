import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, apiPrint, ApiClientError, isAbortError } from '../lib/api';
import { LIVE_SEARCH_DEBOUNCE_MS } from '../lib/search';
import { useDebouncedValue } from '../lib/useDebouncedValue';
import LiveSearchInput, { HighlightedText } from '../components/LiveSearchInput';
import type { ClassItem, FeeRow, FeeStructure, PageResult } from '../lib/types';
import { currentMonth, displayClass, fmtPKR, monthName, todayISO } from '../lib/utils';
import { Badge, Button, Card, EmptyState, ErrorBanner, Field, inputCls, Modal, Pager, Spinner, Tabs, useToast } from '../components/ui';
import Tooltip from '../components/Tooltip'; // P8-TOUR: plain-word tooltips on confusing labels.
import ConfirmDialog from '../components/ConfirmDialog';

function errText(e: unknown): string {
  return e instanceof ApiClientError ? e.message : "Couldn’t load fees.";
}

/** D3: rows with no_structure === true are NOT paid — their class has no
 * fee structure and no record, so the backend's GENERATED 'paid' status
 * (balance 0 <= 0) is a phantom. Show a neutral badge instead. */
function statusBadge(s: FeeRow['status'], noStructure?: boolean, isAdvance?: boolean) {
  if (noStructure) return <Badge tone="slate">No fee structure</Badge>;
  // Advance-paid (2026-12-04): a future month already paid in full.
  if (isAdvance) return <Badge tone="blue">Advance paid</Badge>;
  if (s === 'paid') return <Badge tone="green">Paid</Badge>;
  if (s === 'partial') return <Badge tone="amber">Partial</Badge>;
  return <Badge tone="red">Unpaid</Badge>;
}

export default function FeesPage() {
  const [month, setMonth] = useState(currentMonth());
  const [statusFilter, setStatusFilter] = useState<'all' | 'paid' | 'partial' | 'unpaid'>('all');
  const [classFilter, setClassFilter] = useState('');
  const [search, setSearch] = useState('');
  // Search-reload fix: the query only fires ~200 ms after typing stops
  // (shared hook), the previous request is aborted, and — critically — a
  // refetch NEVER blanks the page. The old code set the single `loading`
  // flag on every debounced search and returned a full-page "Loading
  // fees…" spinner, which unmounted the search box itself on every
  // keystroke (see the user's video: type "St" → blank → list returns).
  // Now `loading` covers the first load only; refetches use `listLoading`
  // and keep the current rows + filters rendered, with only the small
  // spinner inside the search field while the new results are in flight.
  const debouncedSearch = useDebouncedValue(search, LIVE_SEARCH_DEBOUNCE_MS);
  const [fees, setFees] = useState<FeeRow[]>([]);
  const [feeTotals, setFeeTotals] = useState<{ collected: number; pending: number; paid_count: number; unpaid_count: number } | null>(null);
  const [structures, setStructures] = useState<FeeStructure[]>([]);
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [tab, setTab] = useState('fees');
  const [loading, setLoading] = useState(true); // first load only — never set on a refetch
  const [listLoading, setListLoading] = useState(false); // fees-list refetch (search / filter / page)
  const [voucherLoading, setVoucherLoading] = useState(false);
  const feesAbort = useRef<AbortController | null>(null);
  const vouchersAbort = useRef<AbortController | null>(null);
  const [error, setError] = useState('');
  const [paying, setPaying] = useState<FeeRow | null>(null);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  const [editingStructure, setEditingStructure] = useState<FeeStructure | 'new' | null>(null);
  const [deletingStructure, setDeletingStructure] = useState<FeeStructure | null>(null);
  // 6C-2: fee vouchers / challans for the month.
  const [vouchers, setVouchers] = useState<{ voucher_no: string; student_name: string; class_name: string; month: string; amount_due: number; due_date: string; status: string }[]>([]);
  const [voucherBusy, setVoucherBusy] = useState(false);
  // Round 5 (F1): server-side pagination for the monthly list and the
  // vouchers tab. Both used to fetch ?limit=200 with no pager and filter
  // in the browser — with 1111 students only the first 200 rows (all one
  // class) ever rendered, so most students' fees were unreachable and the
  // "Unpaid" filter returned 0 rows despite unpaid vouchers existing.
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [voucherPage, setVoucherPage] = useState(1);
  const [voucherTotal, setVoucherTotal] = useState(0);
  const [voucherPages, setVoucherPages] = useState(1);
  const { push, view } = useToast();

  // Abort in-flight list requests when the page unmounts.
  useEffect(() => () => {
    feesAbort.current?.abort();
    vouchersAbort.current?.abort();
  }, []);

  // Fee structures + classes change rarely and never with the search —
  // load them once (and after a structure change), not on every keystroke.
  const loadMeta = useCallback(() => {
    return Promise.all([
      // GET /fees/structures returns a BARE ARRAY, not a PageResult —
      // reading `.items` off it yields undefined and blanked the page.
      api<FeeStructure[]>('/fees/structures'),
      api<PageResult<ClassItem>>('/classes'),
    ])
      .then(([s, c]) => {
        setStructures(Array.isArray(s) ? s : []);
        setClasses(Array.isArray(c?.items) ? c.items : []);
      })
      .catch(() => setError('Couldn’t load fees.'));
  }, []);

  const loadFees = useCallback(() => {
    // Cancel the previous (now outdated) search request before firing
    // the new one — its late reply must never reach setFees.
    feesAbort.current?.abort();
    const controller = new AbortController();
    feesAbort.current = controller;
    setListLoading(true);
    const q = new URLSearchParams({ month, page: String(page), limit: '50' });
    if (debouncedSearch.trim()) q.set('search', debouncedSearch.trim());
    if (classFilter) q.set('class_id', classFilter);
    if (statusFilter !== 'all') q.set('status', statusFilter);
    api<PageResult<FeeRow> & { totals?: { collected: number; pending: number; paid_count: number; unpaid_count: number } }>(`/fees?${q.toString()}`, { signal: controller.signal })
      .then((f) => {
        setFees(Array.isArray(f?.items) ? f.items : []);
        setTotal(f?.total ?? 0);
        setPages(f?.pages ?? 1);
        setFeeTotals(f?.totals ?? null);
        setError('');
        setLoading(false);
      })
      .catch((e) => {
        if (isAbortError(e)) return; // superseded by a newer keystroke
        setError('Couldn’t load fees.');
        setLoading(false);
      })
      .finally(() => {
        if (feesAbort.current === controller) setListLoading(false);
      });
  }, [month, page, debouncedSearch, classFilter, statusFilter]);

  const loadVouchers = useCallback(() => {
    vouchersAbort.current?.abort();
    const controller = new AbortController();
    vouchersAbort.current = controller;
    setVoucherLoading(true);
    const vq = new URLSearchParams({ month, page: String(voucherPage), limit: '50' });
    api<PageResult<{ voucher_no: string; student_name: string; class_name: string; month: string; amount_due: number; due_date: string; status: string }>>(`/fees/vouchers?${vq.toString()}`, { signal: controller.signal })
      .then((v) => {
        setVouchers(Array.isArray(v?.items) ? v.items : []);
        setVoucherTotal(v?.total ?? 0);
        setVoucherPages(v?.pages ?? 1);
      })
      .catch((e) => {
        if (isAbortError(e)) return;
      })
      .finally(() => {
        if (vouchersAbort.current === controller) setVoucherLoading(false);
      });
  }, [month, voucherPage]);

  // Initial load + refetches. The fees list refetches when month / page /
  // search / filters change; structures + classes load once; vouchers
  // refetch only when the month or voucher page changes — never on a
  // search keystroke (the old code refetched all four on every search).
  useEffect(() => { void loadMeta(); }, [loadMeta]);
  useEffect(() => { void loadFees(); }, [loadFees]);
  useEffect(() => { void loadVouchers(); }, [loadVouchers]);

  // Reload everything (error-banner retry).
  const reloadAll = useCallback(() => {
    void loadMeta();
    void loadFees();
    void loadVouchers();
  }, [loadMeta, loadFees, loadVouchers]);

  // Round 5 (F1): the status filter now runs server-side (see load), so
  // there is no client-side filter anymore — "Unpaid" returns every
  // unpaid row in the school, not just the loaded page. The summary cards
  // use the server totals (whole month, all pages) with a page-local
  // fallback for stale responses without totals.
  const collected = feeTotals?.collected ?? fees.reduce((a, f) => a + (f.amount_paid ?? 0), 0);
  const pending = feeTotals ? Math.max(0, feeTotals.pending) : fees.reduce((a, f) => a + ((f.amount_due ?? 0) - (f.amount_paid ?? 0) - (f.discount ?? 0)), 0);
  const paidCount = feeTotals?.paid_count ?? fees.filter((f) => f.status === 'paid' && !f.no_structure).length;
  const unpaidCount = feeTotals?.unpaid_count ?? fees.filter((f) => f.status === 'unpaid' && !f.no_structure).length;

  if (loading) return <Spinner label="Loading fees…" />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Fees — {monthName(month)}</h1>
          <p className="text-sm text-slate-500">Mark payments, print receipts, and track the month.</p>
        </div>
        <input
          type="month"
          className={inputCls + ' w-auto'}
          value={month}
          onChange={(e) => { setMonth(e.target.value || currentMonth()); setPage(1); setVoucherPage(1); }} autoComplete="off" />
      </div>

      {error && <ErrorBanner message={error} onRetry={reloadAll} />}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card className="p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Collected</p>
          <p className="mt-1 text-2xl font-bold text-brand-700">{fmtPKR(collected)}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Pending</p>
          <p className="mt-1 text-2xl font-bold text-amber-600">{fmtPKR(Math.max(0, pending))}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Paid students</p>
          {/* D3: no_structure rows are excluded from the Paid count (their
              GENERATED 'paid' status is a phantom). Denominator is the
              server-side total across all pages, not the loaded page. */}
          <p className="mt-1 text-2xl font-bold text-slate-900">{paidCount} / {total}</p>
        </Card>
        <Card className="p-4">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Unpaid students</p>
          {/* D3: no_structure rows are excluded here too (defensive — the
              backend synthesises them as 'paid', never 'unpaid'). */}
          <p className="mt-1 text-2xl font-bold text-red-600">{unpaidCount}</p>
        </Card>
      </div>

      <Tabs
        tabs={[
          { key: 'fees', label: 'Monthly fees' },
          { key: 'structures', label: 'Fee structures' },
          { key: 'report', label: 'Monthly report' },
          { key: 'vouchers', label: 'Vouchers' },
          { key: 'scholarships', label: 'Scholarships' },
        ]}
        active={tab}
        onChange={setTab}
      />

      {tab === 'fees' && (
        <>
          <div className="flex flex-wrap gap-2">
            <select className={inputCls + ' w-auto'} value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }}>
              <option value="all">All statuses</option>
              <option value="paid">Paid</option>
              <option value="partial">Partial</option>
              <option value="unpaid">Unpaid</option>
            </select>
            <select className={inputCls + ' w-auto'} value={classFilter} onChange={(e) => { setClassFilter(e.target.value); setPage(1); }} aria-label="Filter by class">
              <option value="">All classes</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  Class {displayClass(c)}
                </option>
              ))}
            </select>
            <LiveSearchInput
              value={search}
              onChange={(q) => { setSearch(q); setPage(1); }}
              placeholder="Search student name…"
              searching={listLoading && debouncedSearch.trim() !== ''}
              ariaLabel="Search students"
            />
          </div>
          {fees.length === 0 ? (
            <EmptyState
              title={search.trim() || classFilter || statusFilter !== 'all' ? 'No student found' : 'No fee records for this month'}
              body={
                search.trim() || classFilter || statusFilter !== 'all'
                  ? 'Try a different search or filter.'
                  : 'Fee records are created automatically at the start of each month from the fee structures.'
              }
              actionLabel="View fee structures"
              onAction={() => setTab('structures')}
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
              <table className="w-full min-w-[680px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-4 py-3">Student</th>
                    <th className="px-4 py-3">Class</th>
                    <th className="px-4 py-3">Due</th>
                    <th className="px-4 py-3">Paid</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Receipt</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {fees.map((f) => (
                    <tr key={`${f.student_id}-${f.month}`} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-medium text-slate-900"><HighlightedText text={f.student_name} query={debouncedSearch} /></td>
                      <td className="px-4 py-2.5">{f.class_name}</td>
                      {/* D4: a no-structure student owes nothing because no
                          structure exists — "Rs 0" in Due/Paid read as a
                          real zero balance next to the "No fee structure"
                          badge. Show "—" instead (the badge already says
                          why); the hover title names the reason. */}
                      <td className="px-4 py-2.5" title={f.no_structure ? 'No fee structure' : undefined}>{f.no_structure ? '—' : fmtPKR(f.amount_due ?? 0)}</td>
                      <td className="px-4 py-2.5" title={f.no_structure ? 'No fee structure' : undefined}>{f.no_structure ? '—' : fmtPKR(f.amount_paid ?? 0)}</td>
                      <td className="px-4 py-2.5">
                        {statusBadge(f.status, f.no_structure, f.month > currentMonth() && f.status === 'paid' && !f.no_structure)}
                        {(f.scholarship_discount ?? 0) > 0 && (
                          <span className="ml-1">
                            <Badge tone="blue">Scholarship</Badge>
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-xs">{f.receipt_no ?? '—'}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          className="mr-3 font-medium text-brand-700 hover:underline disabled:opacity-40"
                          disabled={voucherBusy || !f.record_id}
                          title={f.no_structure ? 'No fee structure for this student' : f.record_id ? 'Generate / print the fee voucher (challan)' : 'No fee record yet — record a payment or run the rollover first'}
                          onClick={async () => {
                            setVoucherBusy(true);
                            try {
                              const v = await api<{ voucher_no: string }>(`/fees/vouchers/by-student`, { method: 'POST', body: { student_id: f.student_id, month } });
                              push('success', `Voucher ${v.voucher_no} ready.`);
                              loadFees();
                              loadVouchers();
                              await apiPrint(`/fees/vouchers/${v.voucher_no}`);
                            } catch (e) {
                              push('error', errText(e));
                            } finally {
                              setVoucherBusy(false);
                            }
                          }}
                        >
                          Voucher
                        </button>
                        {/* Collect and Receipt are ALWAYS rendered, so neither
                            flickers between loads. Collect is enabled whenever
                            there is something to collect: a fee record exists
                            for this student/month, or a structure gives this
                            row an amount due (pay creates the record on the
                            fly). It is disabled only when the month is fully
                            paid, or when there is no structure and no record
                            (nothing due at all). Receipt is enabled only once
                            a payment exists (receipt_no set); otherwise it is
                            disabled with the reason as its hint. */}
                        {/* D4: no_structure rows carry the backend's
                            GENERATED 'paid' status, so the old title chain
                            told them "Already paid in full for this month"
                            even though nothing was ever owed — check
                            no_structure FIRST. Collect stays disabled for
                            them (nothing to collect); only the wording
                            changes. */}
                        <Button
                          variant="secondary"
                          disabled={f.no_structure || f.status === 'paid' || (!f.record_exists && (f.amount_due ?? 0) <= 0)}
                          title={
                            f.no_structure
                              ? 'No fee structure for this student'
                              : f.status === 'paid'
                                ? 'Already paid in full for this month'
                                : !f.record_exists && (f.amount_due ?? 0) <= 0
                                  ? 'No fee structure for this class yet — set one in Fee structures first'
                                  : 'Record a payment for this student'
                          }
                          onClick={() => setPaying(f)}
                        >
                          Collect
                        </Button>{' '}
                        <button
                          className="font-medium text-brand-700 hover:underline disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:no-underline"
                          disabled={!f.receipt_no}
                          title={f.receipt_no ? 'View the payment receipt' : 'No receipt yet — record a payment first'}
                          onClick={async () => {
                            if (!f.receipt_no) return;
                            try {
                              // ?format=json: the receipt endpoint serves an
                              // HTML page by default, which the JSON client
                              // cannot parse (Receipt used to do nothing).
                              const r = await api<ReceiptData>(`/fees/receipts/${f.receipt_no}?format=json`);
                              setReceipt(r);
                            } catch (e) {
                              push('error', errText(e));
                            }
                          }}
                        >
                          Receipt
                        </button>
                        {/* Round 5 (F5): Collect/Receipt on a no-structure
                            row used to silently do nothing — the buttons
                            are disabled (there is nothing to collect) but
                            a disabled button gives no reason. The row
                            already carries the "No fee structure" badge;
                            say in plain words, in the row itself, what to
                            do about it. */}
                        {f.no_structure && (
                          <span className="mt-1 block text-right text-xs text-slate-500">
                            No fee structure yet — add one in Fee structures first.
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {fees.length > 0 && (
            <Pager page={page} pages={pages} total={total} itemLabel="fee records" itemLabelSingular="fee record" onPage={setPage} />
          )}
        </>
      )}

      {tab === 'structures' && (
        <Card className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold">Monthly fee per class</h2>
              <p className="mt-1 text-sm text-slate-500">
                Fee records are made from these each month.
                <Tooltip text="New fee records are created from these structures at the start of each month. Paid records are never re-created." />
              </p>
            </div>
            <Button onClick={() => setEditingStructure('new')}>Add fee structure</Button>
          </div>
          {structures.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="No fee structures yet"
                body="Add a class first, then set its monthly fee here."
                actionLabel="Add your first class"
                actionHref="/classes"
              />
            </div>
          ) : (
            <ul className="mt-4 divide-y divide-slate-100">
              {structures.map((s) => (
                <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span className="font-medium">Class {s.class_name ?? '—'}</span>
                  <span className="text-slate-600">
                    {fmtPKR(s.monthly_amount ?? 0)} / month · from {s.effective_from ?? '—'}
                    {(s.admission_fee ?? 0) > 0 ? ` · admission ${fmtPKR(s.admission_fee ?? 0)}` : ''}
                    {(s.sibling_discount_pct ?? 0) > 0 ? ` · sibling discount ${s.sibling_discount_pct}%` : ''}
                  </span>
                  <span className="flex gap-3">
                    <button className="font-medium text-brand-700 hover:underline" onClick={() => setEditingStructure(s)}>Edit</button>
                    <button className="font-medium text-red-600 hover:underline" onClick={() => setDeletingStructure(s)}>Delete</button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {tab === 'report' && (
        <Card className="p-5">
          <h2 className="text-base font-semibold">Monthly report — {monthName(month)}</h2>
          <p className="mt-2 text-sm text-slate-700">Collected: <strong>{fmtPKR(collected)}</strong></p>
          <p className="text-sm text-slate-700">Pending: <strong>{fmtPKR(Math.max(0, pending))}</strong></p>
          <p className="mt-3 text-sm text-slate-500">
            Paid students skip the 1st-of-month reminders.
            <Tooltip text="Paid students are excluded from the 1st-of-month fee reminders automatically. A full per-class breakdown is available from Reports." />
          </p>
          {/* P8-TOUR: arrears, explained in plain words. */}
          <p className="mt-2 text-sm text-slate-500">
            Arrears
            <Tooltip text="Fee left unpaid from earlier months. It is added to the next month's amount due." />
            {' '}from earlier months are included in the pending amount above.
          </p>
        </Card>
      )}

      {tab === 'vouchers' && (
        <>
          {/* P8-TOUR: voucher, explained in plain words. */}
          <p className="text-sm text-slate-500">
            Vouchers
            <Tooltip text="A voucher (challan) is a printed bill for one student for one month. Generate one from a student's row in the Monthly fees tab, then print it and hand it to the parent." />
          </p>
          {voucherLoading && vouchers.length === 0 ? (
            <Spinner label="Loading vouchers…" />
          ) : vouchers.length === 0 ? (
            <EmptyState
              title="No vouchers for this month"
              body="Generate a voucher (challan) from a student's row in the Monthly fees tab — it shows the amount payable and the due date."
            />
          ) : (
            <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
              <table className="w-full min-w-[640px] text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                    <th className="px-4 py-3">Voucher no.</th>
                    <th className="px-4 py-3">Student</th>
                    <th className="px-4 py-3">Class</th>
                    <th className="px-4 py-3">Payable</th>
                    <th className="px-4 py-3">Due date</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Print</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {vouchers.map((v) => (
                    <tr key={v.voucher_no} className="hover:bg-slate-50">
                      <td className="px-4 py-2.5 font-mono text-xs">{v.voucher_no}</td>
                      <td className="px-4 py-2.5 font-medium">{v.student_name}</td>
                      <td className="px-4 py-2.5">{v.class_name}</td>
                      <td className="px-4 py-2.5">{fmtPKR(v.amount_due)}</td>
                      <td className="px-4 py-2.5">{v.due_date}</td>
                      <td className="px-4 py-2.5">{statusBadge(v.status as FeeRow['status'])}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button className="font-medium text-brand-700 hover:underline" onClick={() => apiPrint(`/fees/vouchers/${v.voucher_no}`).catch((e) => push('error', errText(e)))}>Print</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {vouchers.length > 0 && (
            <Pager page={voucherPage} pages={voucherPages} total={voucherTotal} itemLabel="vouchers" itemLabelSingular="voucher" onPage={setVoucherPage} />
          )}
        </>
      )}

      {tab === 'scholarships' && <ScholarshipsTab classes={classes} />}

      {paying && (
        <PayModal
          fee={paying}
          month={month}
          onClose={() => setPaying(null)}
          onDone={async ({ receipt_no: receiptNo, payment_group_id: groupId }) => {
            setPaying(null);
            push('success', `Payment recorded — receipt ${receiptNo}.`);
            loadFees();
            try {
              // Advance payments fetch the grouped receipt (every month
              // covered); single-month payments fetch the single receipt.
              const r = groupId
                ? await api<ReceiptData>(`/fees/advance-receipts/${groupId}?format=json`)
                : await api<ReceiptData>(`/fees/receipts/${receiptNo}?format=json`);
              setReceipt(r);
            } catch {
              /* receipt view is optional */
            }
          }}
        />
      )}

      {receipt && (
        <Modal title={`Receipt ${receipt.receipt_no}`} onClose={() => setReceipt(null)}>
          <div className="print-area rounded-lg border border-slate-200 p-5 text-sm">
            <p className="text-center text-lg font-bold">{receipt.school_name}</p>
            <p className="text-center text-slate-500">Fee Receipt</p>
            <dl className="mt-4 space-y-1.5">
              <div className="flex justify-between"><dt className="text-slate-500">Receipt no.</dt><dd className="font-mono">{receipt.receipt_no}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-500">Student</dt><dd className="font-medium">{receipt.student_name}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-500">Class</dt><dd>{receipt.class_name}</dd></div>
              {receipt.months?.length ? (
                <>
                  <div className="mt-2 border-t border-slate-200 pt-2 font-medium">Months covered</div>
                  {receipt.months.map((m) => (
                    <div key={m.month} className="flex justify-between">
                      <dt className="text-slate-500">{monthName(m.month)}</dt>
                      <dd>{fmtPKR(m.amount_paid)} · {m.status === 'advance' ? 'Advance paid' : m.status === 'paid' ? 'Paid' : 'Partial'}</dd>
                    </div>
                  ))}
                  <div className="flex justify-between"><dt className="text-slate-500">Total paid</dt><dd className="font-bold">{fmtPKR(receipt.amount_paid)}</dd></div>
                </>
              ) : (
                <>
                  <div className="flex justify-between"><dt className="text-slate-500">Month</dt><dd>{monthName(receipt.month)}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-500">Amount due</dt><dd>{fmtPKR(receipt.amount_due)}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-500">Discount</dt><dd>{fmtPKR(receipt.discount)}</dd></div>
                  <div className="flex justify-between"><dt className="text-slate-500">Amount paid</dt><dd className="font-bold">{fmtPKR(receipt.amount_paid)}</dd></div>
                </>
              )}
              <div className="flex justify-between"><dt className="text-slate-500">Payment method</dt><dd>{receipt.payment_method ?? '—'}</dd></div>
              <div className="flex justify-between"><dt className="text-slate-500">Paid at</dt><dd>{receipt.paid_at ?? '—'}</dd></div>
            </dl>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => window.print()}>Print receipt</Button>
            <Button onClick={() => setReceipt(null)}>Close</Button>
          </div>
        </Modal>
      )}
      {editingStructure && (
        <StructureModal
          structure={editingStructure === 'new' ? null : editingStructure}
          classes={classes}
          takenClassIds={new Set(structures.map((s) => s.class_id))}
          onClose={() => setEditingStructure(null)}
          onDone={(queued) => {
            setEditingStructure(null);
            push('success', queued ? 'Submitted for admin approval — nothing was applied yet.' : 'Fee structure saved.');
            loadMeta();
            loadFees();
          }}
        />
      )}

      {deletingStructure && (
        <ConfirmDialog
          open
          title="Delete this fee structure?"
          message={`Delete the fee structure for Class ${deletingStructure.class_name ?? '—'}? A structure that already produced fee records cannot be deleted — those records stay untouched.`}
          confirmLabel="Delete structure"
          tone="danger"
          onConfirm={async () => {
            try {
              await api(`/fees/structures/${deletingStructure.id}`, { method: 'DELETE' });
              push('success', 'Fee structure deleted.');
              setDeletingStructure(null);
              loadMeta();
              loadFees();
            } catch (e) {
              push('error', errText(e));
            }
          }}
          onCancel={() => setDeletingStructure(null)}
        />
      )}
      {view}
    </div>
  );
}

interface ReceiptData {
  receipt_no: string;
  school_name: string;
  student_name: string;
  class_name: string;
  month: string;
  amount_due: number;
  amount_paid: number;
  discount: number;
  payment_method?: string | null;
  paid_at?: string | null;
  /** Advance payment (2026-12-04): every month covered, each with its own status. */
  months?: { month: string; receipt_no: string; amount_due: number; amount_paid: number; discount: number; balance: number; status: 'paid' | 'partial' | 'advance'; stored_status: string }[];
  payment_group_id?: string;
}

function StructureModal({
  structure,
  classes,
  takenClassIds,
  onClose,
  onDone,
}: {
  structure: FeeStructure | null;
  classes: ClassItem[];
  takenClassIds: Set<string>;
  onClose: () => void;
  onDone: (queued: boolean) => void;
}) {
  const availableClasses = structure
    ? classes.filter((c) => c.id === structure.class_id)
    : classes.filter((c) => !takenClassIds.has(c.id));
  const [classId, setClassId] = useState(structure?.class_id ?? availableClasses[0]?.id ?? '');
  const [monthlyAmount, setMonthlyAmount] = useState(structure ? String(structure.monthly_amount) : '');
  const [admissionFee, setAdmissionFee] = useState(structure ? String(structure.admission_fee ?? 0) : '0');
  const [siblingPct, setSiblingPct] = useState(structure ? String(structure.sibling_discount_pct ?? 0) : '0');
  const [effectiveFrom, setEffectiveFrom] = useState(structure?.effective_from ?? todayISO());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const amount = Number(monthlyAmount);
    const admission = Number(admissionFee);
    const sibling = Number(siblingPct);
    if (!classId) {
      setError('Pick a class first.');
      return;
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      setError('Whole number > 0.');
      return;
    }
    if (!Number.isInteger(admission) || admission < 0) {
      setError('Whole number ≥ 0.');
      return;
    }
    if (!Number.isInteger(sibling) || sibling < 0 || sibling > 100) {
      setError('0–100.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      setError('Pick a valid date.');
      return;
    }
    setBusy(true);
    try {
      const body = {
        class_id: classId,
        monthly_amount: amount,
        admission_fee: admission,
        sibling_discount_pct: sibling,
        effective_from: effectiveFrom,
      };
      const res = structure
        ? await api<Record<string, unknown>>(`/fees/structures/${structure.id}`, { method: 'PATCH', body })
        : await api<Record<string, unknown>>('/fees/structures', { method: 'POST', body });
      // Clerks go through the approval queue (202): the response carries
      // approval_request_id instead of the created structure.
      onDone(typeof res === 'object' && res !== null && 'approval_request_id' in res);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={structure ? `Edit fee structure — Class ${structure.class_name ?? ''}` : 'Add fee structure'} onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      {availableClasses.length === 0 && !structure ? (
        <EmptyState
          title="No class left to price"
          body="Every class already has a fee structure. Add a new class first, or edit an existing structure."
          actionLabel="Add a class"
          actionHref="/classes"
        />
      ) : (
        <form onSubmit={submit} className="space-y-4" autoComplete="off">
          <Field label="Class">
            {structure ? (
              <input className={inputCls} value={`Class ${structure.class_name ?? ''}`} disabled />
            ) : (
              <select className={inputCls} value={classId} onChange={(e) => setClassId(e.target.value)}>
                {availableClasses.map((c) => (
                  <option key={c.id} value={c.id}>
                    Class {displayClass(c)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Monthly amount (PKR)">
            <input className={inputCls} type="number" min={1} step={1} required value={monthlyAmount} onChange={(e) => setMonthlyAmount(e.target.value)} placeholder="e.g. 2500" autoComplete="off" />
          </Field>
          <Field label="Admission fee (PKR, one-time)" tooltip="Added only to a student's first fee record. Enter 0 for none.">
            <input className={inputCls} type="number" min={0} step={1} value={admissionFee} onChange={(e) => setAdmissionFee(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Sibling discount (%)" tooltip="Discount for families with two or more children in the school. Enter 0 for none.">
            <input className={inputCls} type="number" min={0} max={100} step={1} value={siblingPct} onChange={(e) => setSiblingPct(e.target.value)} autoComplete="off" />
          </Field>
          <Field label="Effective from">
            <input className={inputCls} type="date" required value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} autoComplete="off" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Saving…' : structure ? 'Save changes' : 'Add structure'}</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

function PayModal({
  fee,
  month,
  onClose,
  onDone,
}: {
  fee: FeeRow;
  month: string;
  onClose: () => void;
  onDone: (result: { receipt_no: string; payment_group_id?: string }) => void;
}) {
  const remaining = fee.amount_due - fee.amount_paid - fee.discount;
  // Blank by design (frontend hardening): no pre-filled amount — the
  // remaining balance is shown as a hint, never entered for the user.
  const [amount, setAmount] = useState('');
  const [discount, setDiscount] = useState('');
  const [method, setMethod] = useState('Cash');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Advance payment (2026-12-04): "Pay for" dropdown, 1–12 months —
  // parents pay irregular month counts (4, 5, …), not just the old chip
  // set. Picking N only suggests the total (remaining + (N−1) × this
  // month's fee); the amount stays freely editable.
  const monthlyApprox = Math.max(0, fee.amount_due - (fee.arrears ?? 0));
  const [monthsCount, setMonthsCount] = useState(1);
  const pickMonths = (n: number) => {
    setMonthsCount(n);
    if (n > 1 && monthlyApprox > 0) {
      setAmount(String(Math.max(0, remaining) + (n - 1) * monthlyApprox));
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError('');
    const paid = Number(amount);
    if (Number.isNaN(paid) || paid <= 0) {
      setError('Amount > 0.');
      return;
    }
    setConfirming(true);
  };

  const doPay = async () => {
    const paid = Number(amount);
    setBusy(true);
    setConfirming(false);
    try {
      if (monthsCount > 1) {
        const res = await api<{ receipt_no: string; payment_group_id: string }>(`/fees/${fee.student_id}/pay-advance`, {
          method: 'POST',
          body: { month, amount_paid: paid, discount: Number(discount) || 0, payment_method: method },
        });
        onDone({ receipt_no: res.receipt_no, payment_group_id: res.payment_group_id });
      } else {
        const res = await api<{ receipt_no: string }>(`/fees/${fee.student_id}/pay`, {
          method: 'POST',
          body: { month, amount_paid: paid, discount: Number(discount) || 0, payment_method: method },
        });
        onDone({ receipt_no: res.receipt_no });
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Mark fee paid — ${fee.student_name}`} onClose={onClose}>
      {error && <ErrorBanner message={error} />}
      {error && monthsCount === 1 && (Number(amount) || 0) + (Number(discount) || 0) > Math.max(0, remaining) && (
        <p className="mt-2 text-sm text-slate-600">Paying for several months? Set “Pay for” to more months.</p>
      )}
      <p className="mb-4 text-sm text-slate-600">
        Class {fee.class_name} · {monthName(month)} · Due {fmtPKR(fee.amount_due)} · Already paid {fmtPKR(fee.amount_paid)} ·{' '}
        <strong>Remaining {fmtPKR(Math.max(0, remaining))}</strong>
      </p>
      <form onSubmit={submit} className="space-y-4" autoComplete="off">
        <div>
          <label className="mb-1 block text-sm font-medium text-slate-700" htmlFor="pay-for-months">Pay for</label>
          <select
            id="pay-for-months"
            aria-label="Pay for"
            className={inputCls}
            value={monthsCount}
            onChange={(e) => pickMonths(Number(e.target.value))}
          >
            {Array.from({ length: 12 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n === 1 ? 'This month' : `${n} months`}
              </option>
            ))}
          </select>
          {monthsCount > 1 && (
            <p className="mt-1 text-xs text-slate-500">
              Covers {monthsCount} months from {monthName(month)} — oldest dues first, then future months.
            </p>
          )}
        </div>
        <Field label="Amount paid (PKR)" hint={`Remaining: ${fmtPKR(Math.max(0, remaining))}.`} tooltip="Partial payments are allowed — the status updates automatically.">
          <input className={inputCls} type="number" min={1} required value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Enter amount received" autoComplete="off" />
        </Field>
        <Field label="Discount (PKR)">
          <input className={inputCls} type="number" min={0} value={discount} onChange={(e) => setDiscount(e.target.value)} placeholder="0 if no discount" autoComplete="off" />
          {/* P8-TOUR: sibling discount, explained in plain words. */}
          <span className="mt-1 flex items-center text-xs text-slate-500">
            Giving a sibling discount?
            <Tooltip text="A sibling discount is a reduction for families with two or more children in the school. It is taken off the amount due." />
          </span>
          {monthsCount > 1 && (
            <p className="mt-1 text-xs text-slate-500">Discount applies to the first month only.</p>
          )}
        </Field>
        <Field label="Payment method">
          <select className={inputCls} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option>Cash</option>
            <option>JazzCash</option>
            <option>Easypaisa</option>
            <option>Bank transfer</option>
          </select>
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button type="submit" disabled={busy}>{busy ? 'Recording…' : 'Record payment'}</Button>
        </div>
      </form>
      <ConfirmDialog
        open={confirming}
        title="Record this payment?"
        message={
          monthsCount > 1
            ? `Are you sure? This will record a payment of PKR ${Number(amount) || 0} for ${fee.student_name} (Class ${fee.class_name}), covering ${monthsCount} months from ${monthName(month)} — oldest unpaid dues first, then future months${Number(discount) ? `, with a discount of PKR ${Number(discount)} on the first month` : ''}, via ${method}. This cannot be undone from here.`
            : `Are you sure? This will record a payment of PKR ${Number(amount) || 0} for ${fee.student_name} (Class ${fee.class_name}, ${monthName(month)})${Number(discount) ? ` with a discount of PKR ${Number(discount)}` : ''}, via ${method}. This cannot be undone from here.`
        }
        confirmLabel="Confirm payment"
        tone="primary"
        busy={busy}
        onConfirm={doPay}
        onCancel={() => setConfirming(false)}
      />
    </Modal>
  );
}

interface ScholarshipAwardRow {
  id: string;
  student_id: string;
  student_name: string;
  roll_no: number | null;
  class_id: string;
  class_name: string;
  exam_id: string;
  exam_name: string | null;
  exam_type: string;
  group: '3-5' | '6-10';
  position: number;
  percentage: number | null;
  percent: number;
  monthly_amount_at_award: number;
  amount_pkr: number;
  status: string;
  valid_from_month: string;
  valid_until_month: string | null;
  created_at: string;
}

interface ScholarshipPolicyView {
  enabled: boolean;
  top_n_3_5: number;
  top_n_6_10: number;
  default_pct: number;
  pct_1: number;
  pct_2: number;
  pct_3: number;
}

/** Fees > Scholarships (2026-12-04): the auto-listed toppers of classes
 * 3–5 and 6–10 after mid-term/annual results, with the admin-set
 * percentage per student. Policy values are read-only here — they are
 * changed in Settings (Scholarship policy). */
function ScholarshipsTab({ classes }: { classes: ClassItem[] }) {
  const { push } = useToast();
  const [awards, setAwards] = useState<ScholarshipAwardRow[]>([]);
  const [policy, setPolicy] = useState<ScholarshipPolicyView | null>(null);
  const [groupFilter, setGroupFilter] = useState<'all' | '3-5' | '6-10'>('all');
  const [showPast, setShowPast] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ScholarshipAwardRow | null>(null);
  const [discarding, setDiscarding] = useState<ScholarshipAwardRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [addClassId, setAddClassId] = useState('');
  const [addStudents, setAddStudents] = useState<{ id: string; name: string }[]>([]);
  const [addStudentId, setAddStudentId] = useState('');
  const [addPct, setAddPct] = useState('50');
  const [addBusy, setAddBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [a, p] = await Promise.all([
        api<ScholarshipAwardRow[]>('/scholarships'),
        api<ScholarshipPolicyView>('/scholarships/policy'),
      ]);
      setAwards(Array.isArray(a) ? a : []);
      setPolicy(p);
    } catch (e) {
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const loadAddStudents = async (classId: string) => {
    setAddClassId(classId);
    setAddStudentId('');
    setAddStudents([]);
    if (!classId) return;
    try {
      const res = await api<{ items: { id: string; name: string }[] }>(`/classes/${classId}/students?limit=200`);
      setAddStudents(res.items ?? []);
    } catch (e) {
      push('error', errText(e));
    }
  };

  const savePercent = async (award: ScholarshipAwardRow) => {
    const raw = edits[award.id];
    const pct = Number(raw);
    if (raw === undefined || raw === '' || !Number.isInteger(pct) || pct < 0 || pct > 100) {
      push('error', 'Enter a whole percent from 0 to 100.');
      return;
    }
    setSavingId(award.id);
    try {
      await api(`/scholarships/${award.id}`, { method: 'PATCH', body: { percent: pct } });
      push('success', 'Scholarship updated.');
      setEdits((m) => {
        const next = { ...m };
        delete next[award.id];
        return next;
      });
      await load();
    } catch (e) {
      push('error', errText(e));
    } finally {
      setSavingId(null);
    }
  };

  const doRevoke = async () => {
    if (!revoking) return;
    try {
      await api(`/scholarships/${revoking.id}`, { method: 'DELETE' });
      push('success', 'Scholarship removed.');
      setRevoking(null);
      await load();
    } catch (e) {
      push('error', errText(e));
    }
  };

  // Proposed candidates (2026-12-04 follow-up): confirming is the
  // only step that makes a scholarship real — until then no fee
  // record changes. Discarding deletes the draft outright.
  const confirmAward = async (award: ScholarshipAwardRow) => {
    const raw = edits[award.id];
    const pct = raw === undefined || raw === '' ? award.percent : Number(raw);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
      push('error', 'Enter a whole percent from 0 to 100.');
      return;
    }
    setConfirmingId(award.id);
    try {
      await api(`/scholarships/${award.id}/confirm`, { method: 'POST', body: { percent: pct } });
      push('success', `Scholarship confirmed for ${award.student_name}.`);
      setEdits((m) => {
        const next = { ...m };
        delete next[award.id];
        return next;
      });
      await load();
    } catch (e) {
      push('error', errText(e));
    } finally {
      setConfirmingId(null);
    }
  };

  const doDiscard = async () => {
    if (!discarding) return;
    try {
      await api(`/scholarships/${discarding.id}`, { method: 'DELETE' });
      push('success', 'Proposal discarded. No fee record was changed.');
      setDiscarding(null);
      await load();
    } catch (e) {
      push('error', errText(e));
    }
  };

  const doAdd = async () => {
    if (!addStudentId) {
      push('error', 'Pick a student first.');
      return;
    }
    const pct = Number(addPct);
    if (!Number.isInteger(pct) || pct < 0 || pct > 100) {
      push('error', 'Enter a whole percent from 0 to 100.');
      return;
    }
    setAddBusy(true);
    try {
      await api('/scholarships', { method: 'POST', body: { student_id: addStudentId, percent: pct } });
      push('success', 'Scholarship added.');
      setAdding(false);
      setAddClassId('');
      setAddStudentId('');
      await load();
    } catch (e) {
      push('error', errText(e));
    } finally {
      setAddBusy(false);
    }
  };

  const visible = awards.filter(
    (a) => a.status !== 'proposed' && (groupFilter === 'all' || a.group === groupFilter) && (showPast || a.status === 'active'),
  );
  const proposed = awards.filter(
    (a) => a.status === 'proposed' && (groupFilter === 'all' || a.group === groupFilter),
  );

  if (loading && awards.length === 0) return <Spinner label="Loading scholarships…" />;
  return (
    <div>
      {error && <ErrorBanner message={error} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">Scholarships</h2>
          <p className="mt-1 text-sm text-slate-500">
            Top students from mid-term and annual results. The percentage applies to the original monthly fee, including advance months.
          </p>
          {policy && (
            <p className="mt-1 text-sm text-slate-500">
              Top {policy.top_n_3_5} per section (classes 3–5) · top {policy.top_n_6_10} per section (classes 6–10) · 1st {policy.pct_1}% · 2nd {policy.pct_2}% · 3rd {policy.pct_3}%{policy.enabled ? '' : ' · currently off'} ·{' '}
              <a className="font-medium text-brand-700 hover:underline" href="/settings">Change in Settings</a>
            </p>
          )}
        </div>
        <Button onClick={() => setAdding(true)}>Add scholarship</Button>
      </div>

      <div className="mt-4 flex flex-wrap gap-2">
        <select className={inputCls + ' w-auto'} value={groupFilter} onChange={(e) => setGroupFilter(e.target.value as typeof groupFilter)} aria-label="Filter by group">
          <option value="all">Both groups</option>
          <option value="3-5">Classes 3–5</option>
          <option value="6-10">Classes 6–10</option>
        </select>
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" checked={showPast} onChange={(e) => setShowPast(e.target.checked)} />
          Show past scholarships
        </label>
      </div>

      {proposed.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-semibold">Proposed scholarships</h3>
          <p className="mt-1 text-sm text-slate-500">
            Candidates from mid-term and annual results. Confirm each one you want to award — nothing here affects fees until you confirm. You can confirm only the topper, or none at all.
          </p>
          <div className="mt-3 overflow-x-auto rounded-xl border border-amber-200 bg-white">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b border-slate-200 bg-amber-50 text-left text-xs uppercase tracking-wide text-slate-500">
                  <th className="px-4 py-3">Student</th>
                  <th className="px-4 py-3">Class</th>
                  <th className="px-4 py-3">Exam</th>
                  <th className="px-4 py-3">Position</th>
                  <th className="px-4 py-3">Discount</th>
                  <th className="px-4 py-3">Percent</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {proposed.map((a) => (
                  <tr key={a.id} className="hover:bg-slate-50">
                    <td className="px-4 py-2.5 font-medium">{a.student_name}{a.roll_no !== null ? ` (Roll ${a.roll_no})` : ''}</td>
                    <td className="px-4 py-2.5">{a.class_name}</td>
                    <td className="px-4 py-2.5">{a.exam_name ?? a.exam_type}</td>
                    <td className="px-4 py-2.5">{a.position > 0 ? `#${a.position}` : '—'}{a.percentage !== null ? ` · ${Math.round(a.percentage)}%` : ''}</td>
                    <td className="px-4 py-2.5">{fmtPKR(a.amount_pkr)} / month</td>
                    <td className="px-4 py-2.5">
                      <span className="flex items-center gap-1.5">
                        <input
                          className={inputCls + ' w-16 px-2 py-1 text-center'}
                          type="number"
                          min={0}
                          max={100}
                          value={edits[a.id] ?? String(a.percent)}
                          onChange={(e) => setEdits((m) => ({ ...m, [a.id]: e.target.value }))}
                          aria-label={`Percent for ${a.student_name}`}
                        />
                        <span>%</span>
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <span className="flex items-center justify-end gap-3">
                        <button className="font-medium text-brand-700 hover:underline" disabled={confirmingId === a.id} onClick={() => void confirmAward(a)}>
                          {confirmingId === a.id ? 'Confirming…' : 'Confirm'}
                        </button>
                        <button className="font-medium text-red-600 hover:underline" onClick={() => setDiscarding(a)}>Discard</button>
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            title="No scholarships yet"
            body="Top students appear here after mid-term or annual results are saved for classes 3–10."
          />
        </div>
      ) : (
        <div className="mt-4 overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
                <th className="px-4 py-3">Student</th>
                <th className="px-4 py-3">Class</th>
                <th className="px-4 py-3">Exam</th>
                <th className="px-4 py-3">Position</th>
                <th className="px-4 py-3">Discount</th>
                <th className="px-4 py-3">Percent</th>
                <th className="px-4 py-3">Valid</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visible.map((a) => (
                <tr key={a.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5 font-medium">{a.student_name}{a.roll_no !== null ? ` (Roll ${a.roll_no})` : ''}</td>
                  <td className="px-4 py-2.5">{a.class_name}</td>
                  <td className="px-4 py-2.5">{a.exam_name ?? a.exam_type}</td>
                  <td className="px-4 py-2.5">{a.position > 0 ? `#${a.position}` : '—'}{a.percentage !== null ? ` · ${Math.round(a.percentage)}%` : ''}</td>
                  <td className="px-4 py-2.5">{fmtPKR(a.amount_pkr)} / month</td>
                  <td className="px-4 py-2.5">
                    {a.status === 'active' ? (
                      <span className="flex items-center gap-1.5">
                        <input
                          className={inputCls + ' w-16 px-2 py-1 text-center'}
                          type="number"
                          min={0}
                          max={100}
                          value={edits[a.id] ?? String(a.percent)}
                          onChange={(e) => setEdits((m) => ({ ...m, [a.id]: e.target.value }))}
                          aria-label={`Percent for ${a.student_name}`}
                        />
                        <span>%</span>
                        {edits[a.id] !== undefined && edits[a.id] !== String(a.percent) && (
                          <button className="font-medium text-brand-700 hover:underline" disabled={savingId === a.id} onClick={() => void savePercent(a)}>
                            Save
                          </button>
                        )}
                      </span>
                    ) : (
                      <span>{a.percent}%</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    {monthName(a.valid_from_month)}{a.valid_until_month ? ` – ${monthName(a.valid_until_month)}` : ' – now'}
                  </td>
                  <td className="px-4 py-2.5">
                    {a.status === 'active' ? <Badge tone="green">Active</Badge> : a.status === 'revoked' ? <Badge tone="red">Removed</Badge> : <Badge tone="slate">Past</Badge>}
                  </td>
                  <td className="px-4 py-2.5 text-right">
                    {a.status === 'active' && (
                      <button className="font-medium text-red-600 hover:underline" onClick={() => setRevoking(a)}>Remove</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {adding && (
        <Modal title="Add scholarship" onClose={() => setAdding(false)}>
          <div className="space-y-4">
            <Field label="Class">
              <select className={inputCls} value={addClassId} onChange={(e) => void loadAddStudents(e.target.value)}>
                <option value="">Pick a class</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>{displayClass(c)}</option>
                ))}
              </select>
            </Field>
            <Field label="Student">
              <select className={inputCls} value={addStudentId} onChange={(e) => setAddStudentId(e.target.value)} disabled={!addClassId}>
                <option value="">Pick a student</option>
                {addStudents.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </Field>
            <Field label="Percent of the monthly fee">
              <input className={inputCls} type="number" min={0} max={100} value={addPct} onChange={(e) => setAddPct(e.target.value)} />
            </Field>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setAdding(false)}>Cancel</Button>
              <Button onClick={() => void doAdd()} disabled={addBusy}>{addBusy ? 'Adding…' : 'Add scholarship'}</Button>
            </div>
          </div>
        </Modal>
      )}

      <ConfirmDialog
        open={revoking !== null}
        title="Remove this scholarship?"
        message={revoking ? `This will remove ${revoking.student_name}'s ${revoking.percent}% scholarship. Future fee records will no longer include the discount.` : ''}
        confirmLabel="Remove scholarship"
        tone="danger"
        onConfirm={() => void doRevoke()}
        onCancel={() => setRevoking(null)}
      />

      <ConfirmDialog
        open={discarding !== null}
        title="Discard this proposal?"
        message={discarding ? `${discarding.student_name} will not get a scholarship from this proposal. No fee record has been changed.` : ''}
        confirmLabel="Discard proposal"
        tone="danger"
        onConfirm={() => void doDiscard()}
        onCancel={() => setDiscarding(null)}
      />
    </div>
  );
}
