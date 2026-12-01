/**
 * Ali Nawaz PDC — the PDC Cashbook (spec §1, §2, §3)
 *
 * The heart of the software. Summary bar, quick-entry buttons, one powerful
 * search, and the complete transaction register — all on one screen, fully
 * keyboard-driven, with every routine entry opening as a modal over this page
 * rather than navigating away.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PageHeader } from '@/components/ui/PageHeader';
import { Icon, type IconName } from '@/components/ui/Icon';
import { Combo } from '@/components/ui/Combo';
import { ConfirmDialog } from '@/components/ui/Modal';
import { PdcForm, type PdcFormKind } from '@/components/pdc/PdcForms';
import { ChequeActionDialog, type ChequeAction } from '@/components/pdc/ChequeActions';
import { DetailsDrawer } from '@/components/pdc/DetailsDrawer';
import { EditTxnModal, canEdit } from '@/components/pdc/EditTxnModal';
import { ChequePanel } from '@/components/pdc/ChequePanel';
import { SetupChecklist } from '@/components/pdc/SetupChecklist';
import { usePdc } from '@/store/pdcStore';
import { computeSummary, bankAccountLabel } from '@/lib/pdcEngine';
import {
  applyFilters,
  buildAlerts,
  buildRegister,
  EMPTY_FILTERS,
  lowBalanceAccounts,
  rowTotals,
  settledState,
  paidAndReceived,
  type RegisterFilters,
} from '@/lib/pdcRegister';
import { bankBalances } from '@/lib/pdcEngine';
import type { PdcTxnType, RegisterRow, SummaryFilter } from '@/types/pdc';
import { formatMoney, formatDate, formatNumber, todayISO, cx } from '@/lib/utils';
import { toast } from '@/store/toast';
import './pdc.css';

const TXN_TYPES: Array<PdcTxnType | 'all'> = [
  'all', 'Sale', 'Purchase', 'Expense', 'Income',
  'PDC Received', 'PDC Issued', 'Cash Received', 'Cash Paid',
  'Debit Adjustment', 'Credit Adjustment', 'Party Transfer', 'Cheque Endorsement',
  'Bank Transfer', 'Cheque Deposited', 'Cheque Cleared', 'Cheque Bounced', 'Reversal',
];

const STATUSES = [
  'all', 'pending', 'transferred', 'deposited', 'presented',
  'cleared', 'bounced', 'returned', 'cancelled', 'replaced',
];

/**
 * Entry buttons grouped by purpose. `in` = money/value coming toward you,
 * `out` = going away — so the colour always means the same thing.
 */
interface EntryButton {
  kind: NonNullable<PdcFormKind>;
  label: string;
  icon: IconName;
  key?: string;
  variant: string;
  title: string;
}

const ENTRY_GROUPS: Array<{ label: string; buttons: EntryButton[] }> = [
  {
    // The four everyday modules, plus Expense for running costs.
    label: 'Record',
    buttons: [
      { kind: 'sale', label: 'Sale', icon: 'trend-up', key: 'F1', variant: 'in', title: 'Goods or services sold' },
      { kind: 'purchase', label: 'Purchase', icon: 'trend-down', key: 'F2', variant: 'out', title: 'Goods or services bought' },
      { kind: 'cash-received', label: 'Receive', icon: 'arrow-down', key: 'F3', variant: 'in', title: 'Money received — cash or cheque' },
      { kind: 'cash-paid', label: 'Pay', icon: 'arrow-up', key: 'F4', variant: 'out', title: 'Money paid — cash or cheque' },
      { kind: 'expense', label: 'Expense', icon: 'receipt', key: 'F5', variant: 'accent-orange', title: 'Rent, salary, fuel and other running costs' },
    ],
  },
]

/** How many Cash Book rows are drawn before "Show more". */
const ROWS_AT_A_TIME = 200;

export function PdcCashbook() {
  const store = usePdc();
  const data = store.dataset();
  const cur = data.settings.currency;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const today = todayISO();

  const [form, setForm] = useState<PdcFormKind>(null);
  const [formParty, setFormParty] = useState('');
  const [formCheque, setFormCheque] = useState('');
  const [selParty, setSelParty] = useState('');
  const [filters, setFilters] = useState<RegisterFilters>(EMPTY_FILTERS);
  const [showFilters, setShowFilters] = useState(false);

  /** First and last day of the month containing `d` (an ISO date). */
  const monthBounds = (d: string) => {
    const [y, m] = d.split('-').map(Number);
    const last = new Date(y, m, 0).getDate();
    const mm = String(m).padStart(2, '0');
    return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` };
  };
  const thisMonth = monthBounds(today);
  /** Is the current date filter exactly one whole calendar month? */
  const monthOn = (b: { from: string; to: string }) => filters.from === b.from && filters.to === b.to;
  /** Step the filter to the previous / next month from whatever month is shown. */
  const stepMonth = (delta: number) => {
    const base = filters.from || today;
    const [y, m] = base.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    const b = monthBounds(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`);
    setFilters((f) => ({ ...f, from: b.from, to: b.to }));
  };
  const shownMonthLabel = filters.from
    ? new Date(Number(filters.from.slice(0, 4)), Number(filters.from.slice(5, 7)) - 1, 1)
        .toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })
    : '';

  const [selected, setSelected] = useState(-1);
  const [detail, setDetail] = useState<RegisterRow | null>(null);
  const [chequeAction, setChequeAction] = useState<{ id: string; action: ChequeAction }>({ id: '', action: null });
  const [toReverse, setToReverse] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<string | null>(null);
  const [toEdit, setToEdit] = useState<RegisterRow | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  const register = useMemo(() => buildRegister(data), [data]);
  const shown = useMemo(() => applyFilters(register, filters, today), [register, filters, today]);
  const summary = useMemo(() => computeSummary(data, today), [data, today]);
  const alerts = useMemo(() => buildAlerts(data, today), [data, today]);
  const lowBalance = useMemo(
    () => (data.settings.lowBalanceWarnings ? lowBalanceAccounts(data, bankBalances(data), today) : []),
    [data, today]
  );

  /**
   * Totals across the rows currently ON SCREEN, so narrowing to one party or
   * one month totals that selection rather than the whole book. Computed in
   * pdcRegister so the same rule is tested and cannot drift from the screen.
   */
  const totals = useMemo(() => rowTotals(shown), [shown]);
  const periodSales = useMemo(
    () => rowTotals(shown.filter((r) => r.txn.type === 'Sale')).amount,
    [shown]
  );
  /** Money received and paid in the period on screen — completed payments only. */
  const periodPayments = useMemo(() => {
    const { received, paid } = paidAndReceived(data, { from: filters.from, to: filters.to });
    return {
      received: received.reduce((s, p) => s + p.amount, 0),
      paid: paid.reduce((s, p) => s + p.amount, 0),
    };
  }, [data, filters.from, filters.to]);

  const openForm = (kind: PdcFormKind) => {
    setFormParty(selParty);
    setFormCheque('');
    setForm(kind);
  };

  /**
   * Arriving from a statement's Transfer button (`/cashbook?transfer=<txnId>`):
   * open the right transfer form for that entry, then drop the parameter so a
   * refresh does not reopen it.
   */
  useEffect(() => {
    const txnId = params.get('transfer');
    if (!txnId) return;
    const row = register.find((r) => r.txn.id === txnId);
    if (row) {
      const c = row.cheque;
      const endorsable = c && c.direction === 'received' && c.status === 'pending';
      setFormParty(row.txn.partyId ?? '');
      setFormCheque(endorsable ? c!.id : '');
      setForm(endorsable ? 'cheque-transfer' : 'party-transfer');
    }
    setParams(new URLSearchParams(), { replace: true });
  }, [params, register]);

  // --- keyboard: F-keys + row navigation (spec §3, §25) --------------------
  useEffect(() => {
    const held = new Set<string>();

    const typingIn = (el: Element | null) => {
      const tag = (el as HTMLElement)?.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' ||
        (el as HTMLElement)?.isContentEditable;
    };

    const onKey = (e: KeyboardEvent) => {
      const active = document.activeElement;
      const modalOpen = !!document.querySelector('.modal, .combo-pop');
      const mod = e.ctrlKey || e.metaKey;

      // Ctrl+F / Ctrl+K — focus search from anywhere.
      if (mod && (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }

      // Function keys open the entry forms (spec §2). Blocked while a modal is
      // open so the form's own keyboard flow is never hijacked.
      const fnMap: Record<string, () => void> = {
        F1: () => openForm('sale'),
        F2: () => openForm('purchase'),
        F3: () => openForm('cash-received'),
        F4: () => openForm('cash-paid'),
        F5: () => openForm('expense'),
        F8: () => navigate('/ledger'),
        F9: () => searchRef.current?.focus(),
        F10: () => navigate('/reports'),
      };
      if (e.key in fnMap) {
        e.preventDefault(); // block browser Help/find
        if (modalOpen && e.key !== 'F9') return;
        if (e.repeat || held.has(e.key)) return; // fire once per physical press
        held.add(e.key);
        fnMap[e.key]();
        return;
      }

      // Row navigation only when not typing and no dialog is open.
      if (modalOpen || typingIn(active)) return;
      if (shown.length === 0) return;
      const last = shown.length - 1;

      switch (e.key) {
        case 'ArrowDown': e.preventDefault(); setSelected((s) => Math.min(s < 0 ? 0 : s + 1, last)); break;
        case 'ArrowUp': e.preventDefault(); setSelected((s) => Math.max(s <= 0 ? 0 : s - 1, 0)); break;
        case 'PageDown': e.preventDefault(); setSelected((s) => Math.min((s < 0 ? 0 : s) + 10, last)); break;
        case 'PageUp': e.preventDefault(); setSelected((s) => Math.max((s < 0 ? 0 : s) - 10, 0)); break;
        case 'Home': e.preventDefault(); setSelected(0); break;
        case 'End': e.preventDefault(); setSelected(last); break;
        case 'Enter':
          if (selected >= 0) { e.preventDefault(); setDetail(shown[selected]); }
          break;
        // Delete removes the entry outright (for typos). Shift+Delete posts a
        // reversing entry instead, keeping both sides in history.
        case 'Delete':
        case 'Backspace':
          if (selected >= 0) {
            e.preventDefault();
            if (e.shiftKey) setToReverse(shown[selected].txn.id);
            else setToDelete(shown[selected].txn.id);
          }
          break;
      }
    };

    const onUp = (e: KeyboardEvent) => held.delete(e.key);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onUp);
    };
  }, [shown, selected, selParty, navigate]);

  /**
   * Draw the newest rows first and the rest on request: drawing all ~3,000
   * rows at once froze the page for seconds on every change. Totals, cards and
   * search still cover every entry — only the drawing is held back.
   */
  const [limit, setLimit] = useState(ROWS_AT_A_TIME);
  useEffect(() => { setLimit(ROWS_AT_A_TIME); }, [filters]);
  // Moving the selection past the drawn rows (↓, PageDown, End) draws more.
  useEffect(() => {
    if (selected >= limit) setLimit(Math.ceil((selected + 1) / ROWS_AT_A_TIME) * ROWS_AT_A_TIME);
  }, [selected, limit]);
  // A printout of this page still carries every row.
  useEffect(() => {
    const all = () => flushSync(() => setLimit(Infinity));
    window.addEventListener('beforeprint', all);
    return () => window.removeEventListener('beforeprint', all);
  }, []);

  // Keep the selected row in view (spec §3).
  useEffect(() => {
    if (selected < 0) return;
    tableRef.current?.querySelector('tr.row-selected')?.scrollIntoView({ block: 'nearest' });
  }, [selected, limit]);

  // Clamp the selection when filtering shrinks the list.
  useEffect(() => {
    setSelected((s) => (s >= shown.length ? shown.length - 1 : s));
  }, [shown.length]);

  /**
   * A trade view (Sale or Purchase only) reads like an invoice list, so it
   * drops the cheque, holder and reference columns that never apply to a trade
   * and shows Quantity and Rate as columns of their own instead.
   */
  const tradeView = filters.type === 'Sale' || filters.type === 'Purchase';

  const partyOptions = data.parties.filter((p) => p.active).map((p) => ({ id: p.id, label: p.name }));
  const accountOptions = data.bankAccounts
    .filter((a) => a.active)
    .map((a) => ({ id: a.id, label: bankAccountLabel(data.banks, data.bankAccounts, a.id) }));

  const setCard = (card: SummaryFilter) =>
    setFilters((f) => ({ ...f, card: f.card === card ? 'all' : card }));

  /**
   * The four numbers that matter day to day. Everything else (cheque ageing,
   * sales/purchase/expense splits) lives in Reports rather than cluttering the
   * working screen. Clicking a card filters the register below.
   */
  const cards: Array<{
    key: SummaryFilter; label: string; value: number; tone?: string; hint?: string;
    /** When set, the card navigates there instead of filtering the register. */
    go?: string;
    /** A plain count rather than a money figure (quantities are not currency). */
    plain?: boolean;
  }> = [
    {
      key: 'all',
      label: 'Total Cheques',
      value: summary.totalCheques,
      tone: 'hero',
      hint: `${summary.totalChequeCount} outstanding`,
    },
    // Cash in hand, and one click to the account behind it.
    {
      key: 'all',
      label: 'Cash in Hand',
      value: summary.cashBalance,
      tone: summary.cashBalance >= 0 ? 'pos' : 'neg',
      hint: 'open the Cash Account',
      go: '/ledger?cash=1',
    },
    // Sales for the period on screen: this month, a stepped month, or all.
    {
      key: 'sales',
      label: shownMonthLabel ? `Sales · ${shownMonthLabel}` : 'Sales',
      value: periodSales,
      tone: 'pos',
      hint: shownMonthLabel ? 'for the month shown' : 'all dates',
    },
    // How much stock actually moved, across the rows currently shown.
    {
      key: 'all',
      label: 'Total Quantity',
      value: totals.qty,
      tone: 'qty',
      plain: true,
      hint: shown.length === register.length
        ? 'all entries'
        : `${formatNumber(shown.length)} of ${formatNumber(register.length)} shown`,
    },
    { key: 'expenses', label: 'Expenses', value: summary.totalExpenses, tone: 'neg' },
    // Money that has actually come in and gone out — the client records an
    // entry only once the payment is made, so these are the figures that matter.
    {
      key: 'received',
      label: shownMonthLabel ? `Received · ${shownMonthLabel}` : 'Received',
      value: periodPayments.received,
      tone: 'pos',
      hint: 'tap to list every payment in',
    },
    {
      key: 'paid',
      label: shownMonthLabel ? `Paid · ${shownMonthLabel}` : 'Paid',
      value: periodPayments.paid,
      tone: 'neg',
      hint: 'tap to list every payment out',
    },
    {
      key: 'all',
      label: summary.netProfit >= 0 ? 'Profit' : 'Loss',
      value: Math.abs(summary.netProfit),
      tone: summary.netProfit >= 0 ? 'pos' : 'neg',
    },
  ];

  const activeFilterCount =
    (filters.type !== 'all' ? 1 : 0) + (filters.status !== 'all' ? 1 : 0) +
    (filters.partyId ? 1 : 0) + (filters.bankAccountId ? 1 : 0) +
    (filters.from ? 1 : 0) + (filters.to ? 1 : 0) + (filters.card !== 'all' ? 1 : 0);

  const doReverse = async () => {
    const id = toReverse;
    setToReverse(null);
    if (!id) return;
    await store.reverse(id);
    setDetail(null);
  };

  const doDelete = async () => {
    const id = toDelete;
    setToDelete(null);
    if (!id) return;
    // The Firestore subscription pushes the removal straight back, so the row
    // disappears from the register as soon as the write lands.
    if (await store.deleteTransaction(id)) setDetail(null);
  };

  const printRow = (row: RegisterRow) => {
    // Printing a single voucher reuses the browser print of the details panel.
    toast.info(`Use Reports (F10) for full statements · ${row.txn.reference}`);
    window.print();
  };

  const activeCheque = data.cheques.find((c) => c.id === chequeAction.id) ?? null;

  return (
    <div className="pdc-page">
      <PageHeader
        title="Cash Book"
        subtitle="Sales, purchases, cheques, payments & ledgers — one screen"
      />

      {/* --- Alerts (spec §24) --- */}
      {(alerts.length > 0 || lowBalance.length > 0) && (
        <div className="pdc-alerts no-print">
          {alerts.map((a) => (
            <button
              key={a.kind}
              className={cx('pdc-alert', a.severity)}
              onClick={() => {
                if (a.kind === 'due-today') setCard('due-today');
                else if (a.kind === 'overdue') setCard('overdue');
                else if (a.kind === 'bounced') setCard('bounced');
              }}
            >
              <Icon name="alert-circle" size={14} />
              <span>{a.message}</span>
              <span className="mono">{formatMoney(a.amount, cur)}</span>
            </button>
          ))}
          {lowBalance.map((b) => (
            <div key={b.accountId} className="pdc-alert danger">
              <Icon name="alert-circle" size={14} />
              <span>{b.label}: balance {formatMoney(b.balance, cur)} below {formatMoney(b.upcoming, cur)} due</span>
            </div>
          ))}
        </div>
      )}

      <SetupChecklist />

      {/* --- Summary bar: the four day-to-day numbers --- */}
      <div className="pdc-cards pdc-cards-main">
        {cards.map((c, ci) => (
          <button
            key={`${c.label}-${ci}`}
            className={cx('pdc-card', c.tone, c.key !== 'all' && filters.card === c.key && 'active')}
            onClick={() => (c.go ? navigate(c.go) : c.key !== 'all' && setCard(c.key))}
            title={c.hint}
          >
            <span className="pdc-card-label">{c.label}</span>
            <span className="pdc-card-value mono">
              {c.plain ? formatNumber(c.value) : formatMoney(c.value, cur)}
            </span>
            {c.hint && <span className="pdc-card-hint">{c.hint}</span>}
          </button>
        ))}
      </div>

      {/* --- Quick entry (spec §2) --- */}
      <div className="card pdc-entry no-print">
        <div className="pdc-entry-row">
          <div className="field pdc-entry-party">
            <label>Party <span className="faint">(pre-fills the form)</span></label>
            <Combo
              value={selParty}
              options={partyOptions}
              placeholder="Select or create a party"
              allowCreate
              onChange={setSelParty}
              onCreate={async (name) => (await store.saveParty({ name }))?.id ?? ''}
            />
          </div>
          {/* Entry buttons grouped by what they do, so the right one is easy
              to find: trading · cash · cheques · other. */}
          <div className="pdc-entry-groups">
            {ENTRY_GROUPS.map((g) => (
              <div key={g.label} className="pdc-btn-group">
                <span className="pdc-btn-group-label">{g.label}</span>
                <div className="pdc-btn-row">
                  {g.buttons.map((b) => (
                    <button
                      key={b.kind}
                      className={cx('pdc-btn', b.variant)}
                      onClick={() => openForm(b.kind)}
                      title={b.title}
                    >
                      <Icon name={b.icon} size={16} />
                      {b.label}
                      {b.key && <kbd>{b.key}</kbd>}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* --- Search & filters (spec §2) --- */}
      <div className="card pdc-search-card no-print">
        {/* Quick filters — the views asked for most often, one click each. */}
        <div className="quick-filters no-print">
          {([
            { label: 'All', on: filters.card === 'all' && filters.method === 'all' && !filters.from && filters.type === 'all',
              set: () => setFilters((f) => ({ ...f, card: 'all', method: 'all', type: 'all', from: '', to: '' })) },
            { label: 'Today', on: filters.from === today && filters.to === today,
              set: () => setFilters((f) => ({ ...f, from: today, to: today })) },
            { label: 'This Month', on: monthOn(thisMonth),
              set: () => setFilters((f) => ({ ...f, from: thisMonth.from, to: thisMonth.to })) },
            // Sales and Purchases switch the list to the simplified invoice
            // layout — Date, Item, Qty, Rate, Description, Party, Amount. They
            // belong on the front of the screen, not buried under Filters.
            { label: 'Sales', on: filters.type === 'Sale',
              set: () => setFilters((f) => ({ ...f, type: f.type === 'Sale' ? 'all' : 'Sale' })) },
            { label: 'Purchases', on: filters.type === 'Purchase',
              set: () => setFilters((f) => ({ ...f, type: f.type === 'Purchase' ? 'all' : 'Purchase' })) },
            // Money in and money out, each on its own — so a Pay entry is never
            // read among receipts, or the other way round.
            { label: 'Receive', on: filters.type === 'Cash Received',
              set: () => setFilters((f) => ({ ...f, type: f.type === 'Cash Received' ? 'all' : 'Cash Received' })) },
            { label: 'Pay', on: filters.type === 'Cash Paid',
              set: () => setFilters((f) => ({ ...f, type: f.type === 'Cash Paid' ? 'all' : 'Cash Paid' })) },
            { label: 'Cash', on: filters.method === 'cash',
              set: () => setFilters((f) => ({ ...f, method: f.method === 'cash' ? 'all' : 'cash' })) },
            { label: 'Bank', on: filters.method === 'bank',
              set: () => setFilters((f) => ({ ...f, method: f.method === 'bank' ? 'all' : 'bank' })) },
            { label: 'Cheque', on: filters.method === 'cheque',
              set: () => setFilters((f) => ({ ...f, method: f.method === 'cheque' ? 'all' : 'cheque' })) },
            { label: 'Credit', on: filters.method === 'credit',
              set: () => setFilters((f) => ({ ...f, method: f.method === 'credit' ? 'all' : 'credit' })) },
            { label: 'Pending', on: filters.status === 'pending',
              set: () => setFilters((f) => ({ ...f, status: f.status === 'pending' ? 'all' : 'pending' })) },
            { label: 'Cleared', on: filters.status === 'cleared',
              set: () => setFilters((f) => ({ ...f, status: f.status === 'cleared' ? 'all' : 'cleared' })) },
            { label: 'Overdue', on: filters.card === 'overdue',
              set: () => setCard('overdue') },
          ]).map((c) => (
            <button key={c.label} className={cx('chip', c.on && 'chip-done')} onClick={c.set}>
              {c.label}
            </button>
          ))}
          {/* Step month by month — every month's sales, purchases and totals
              without typing a date range. */}
          <span className="month-stepper">
            <button className="chip" title="Previous month" onClick={() => stepMonth(-1)}>‹</button>
            <span className="faint" style={{ minWidth: 110, textAlign: 'center' }}>
              {shownMonthLabel || 'All dates'}
            </span>
            <button className="chip" title="Next month" onClick={() => stepMonth(1)}>›</button>
          </span>
        </div>

        <div className="pdc-search-row">
          <div className="pdc-search-box">
            <Icon name="search" size={16} />
            <input
              ref={searchRef}
              className="input"
              placeholder="Search party, cheque no, bank, reference, amount, date, status…  (F9)"
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { e.currentTarget.blur(); setFilters((f) => ({ ...f, search: '' })); }
                if (e.key === 'ArrowDown') { e.preventDefault(); e.currentTarget.blur(); setSelected(0); }
              }}
            />
          </div>
          <button
            className={cx('btn', activeFilterCount > 0 && 'btn-primary')}
            onClick={() => setShowFilters((v) => !v)}
          >
            <Icon name="filter" size={15} /> Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
          </button>
          {activeFilterCount > 0 && (
            <button className="btn btn-ghost" onClick={() => setFilters({ ...EMPTY_FILTERS, search: filters.search })}>
              Clear
            </button>
          )}
        </div>

        {showFilters && (
          <div className="pdc-filter-grid">
            <div className="field">
              <label>Type</label>
              <select
                className="input"
                value={filters.type}
                onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value as any }))}
              >
                {TXN_TYPES.map((t) => <option key={t} value={t}>{t === 'all' ? 'All types' : t}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Status</label>
              <select
                className="input"
                value={filters.status}
                onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
              >
                {STATUSES.map((s) => <option key={s} value={s}>{s === 'all' ? 'All statuses' : s}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Party</label>
              <Combo
                value={filters.partyId}
                options={[{ id: '', label: 'All parties' }, ...partyOptions]}
                placeholder="All parties"
                onChange={(v) => setFilters((f) => ({ ...f, partyId: v }))}
              />
            </div>
            <div className="field">
              <label>Bank Account</label>
              <Combo
                value={filters.bankAccountId}
                options={[{ id: '', label: 'All accounts' }, ...accountOptions]}
                placeholder="All accounts"
                onChange={(v) => setFilters((f) => ({ ...f, bankAccountId: v }))}
              />
            </div>
            <div className="field">
              <label>From</label>
              <input className="input" type="date" value={filters.from}
                onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
            </div>
            <div className="field">
              <label>To</label>
              <input className="input" type="date" value={filters.to}
                onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
            </div>
          </div>
        )}
      </div>

      {/* --- Every cheque, in and out, visible without leaving this screen --- */}
      <ChequePanel
        today={today}
        onOpen={(chequeId) => {
          // Jump to the row that created this cheque so the drawer shows its
          // full accounting effect and movement timeline.
          const row = register.find((r) => r.cheque?.id === chequeId);
          if (row) setDetail(row);
        }}
        onToCash={(chequeId) => setChequeAction({ id: chequeId, action: 'to-cash' })}
      />

      {/* --- Transaction register (spec §3) --- */}
      <div className="card pdc-register-card">
        <div className="pdc-register-head">
          <div className="stmt-title" style={{ margin: 0 }}>
            Transactions · {formatNumber(shown.length)}
            {shown.length !== register.length && <span className="faint"> of {formatNumber(register.length)}</span>}
          </div>
          <div className="faint pdc-keyhint no-print">
            ↑↓ move · Enter details · Del delete · Shift+Del reverse
          </div>
        </div>

        {shown.length === 0 ? (
          <div className="empty">
            {register.length === 0
              ? <>No transactions yet. Press <strong>F1</strong> for a sale, <strong>F3</strong> for a cash receipt, or <strong>F5</strong> to record a cheque received.</>
              : <>No transactions match the current search or filters.</>}
          </div>
        ) : (
          <div className="table-wrap pdc-table-wrap" ref={tableRef}>
            {/* stack-sm turns each row into a labelled card on phones, so the
                15-column register never forces horizontal page scrolling. */}
            <table className="grid pdc-grid stack-sm">
              <thead>
                <tr>
                  {/* Reading order: WHEN → WHAT (item, qty, rate, method) →
                      DESCRIPTION → WHO → MONEY → STATUS. The figures that
                      explain the amount come before the free text, so the eye
                      reaches Qty and Rate without crossing a sentence. */}
                  {tradeView ? (
                    // Date · Description · Qty · Rate · Party · Amount — an
                    // invoice list. Nothing about how it was paid appears here,
                    // because a sale is not a payment: the customer may settle
                    // later, and in several instalments.
                    <>
                      <th className="mid">Date</th><th>Description</th>
                      <th className="num">Qty</th><th className="num">Rate</th>
                      <th>Party</th><th className="num">Amount</th>
                      <th className="no-print"></th>
                    </>
                  ) : (
                    <>
                      <th className="mid">Date</th><th className="mid">Reference</th><th className="mid">Type</th>
                      <th>Item</th>
                      <th className="num">Qty</th><th className="num">Rate</th>
                      <th className="mid">Method</th>
                      <th>Description</th>
                      <th>From</th><th>To</th>
                      <th className="mid">Cheque #</th><th className="mid">Due Date</th><th>Bank</th>
                      <th className="num">Debit</th><th className="num">Credit</th>
                      <th className="num">Balance</th>
                      <th className="mid">Status</th><th>Holder</th>
                      <th className="no-print"></th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, limit).map((row, idx) => {
                  const { txn, cheque } = row;
                  return (
                    <tr
                      key={txn.id}
                      className={cx(idx === selected && 'row-selected', txn.reversed && 'row-reversed')}
                      onClick={() => setSelected(idx)}
                      onDoubleClick={() => setDetail(row)}
                    >
                      {tradeView ? (
                        <>
                          <td data-label="Date" className="mid">{formatDate(txn.date)}</td>
                          {/* One plain line naming what this was — "Rizwan
                              Lunch". The user's own words first, then the item
                              they picked, then the category. */}
                          <td data-label="Description">
                            {txn.description || txn.itemName || txn.category || '—'}
                          </td>
                          <td data-label="Qty" className="num mono">
                            {txn.quantity !== undefined ? formatNumber(txn.quantity) : '—'}
                          </td>
                          <td data-label="Rate" className="num mono">
                            {txn.rate !== undefined ? formatMoney(txn.rate, cur) : '—'}
                          </td>
                          <td data-label="Party">{row.partyName || '—'}</td>
                          <td data-label="Amount" className="num mono">
                            {formatMoney(txn.amount, cur)}
                          </td>
                          <td className="no-print actions-cell">
                            <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }}>
                              <button className="btn btn-ghost btn-icon btn-sm" title="Details (Enter)"
                                onClick={(e) => { e.stopPropagation(); setDetail(row); }}>
                                <Icon name="eye" size={14} />
                              </button>
                              <button className="btn btn-ghost btn-icon btn-sm" title="Edit this entry"
                                onClick={(e) => { e.stopPropagation(); setToEdit(row); }}>
                                <Icon name="settings" size={14} />
                              </button>
                              <button className="btn btn-ghost btn-icon btn-sm del-btn" title="Delete permanently (Del)"
                                onClick={(e) => { e.stopPropagation(); setToDelete(txn.id); }}>
                                <Icon name="trash" size={14} />
                              </button>
                            </div>
                          </td>
                        </>
                      ) : (
                      <>
                      <td data-label="Date" className="mid">{formatDate(txn.date)}</td>
                      <td data-label="Reference" className="mono mid">{txn.reference}</td>
                      <td data-label="Type" className="mid"><span className="pdc-type">{txn.type}</span></td>
                      <td data-label="Item">
                        {txn.itemName || txn.category
                          ? <span className="item-name">{txn.itemName || txn.category}</span>
                          : <span className="faint">—</span>}
                      </td>
                      {/* Quantity and Rate stand as their own columns so the
                          figures line up down the page and explain the Amount
                          without being buried under the item name. */}
                      <td data-label="Qty" className="num mono">
                        {txn.quantity !== undefined ? formatNumber(txn.quantity) : '—'}
                      </td>
                      <td data-label="Rate" className="num mono">
                        {txn.rate !== undefined ? formatMoney(txn.rate, cur) : '—'}
                      </td>
                      <td data-label="Method" className="mid">
                        <span className={cx('method-pill', `m-${row.method.toLowerCase()}`)}>
                          {row.method}
                        </span>
                        {row.bankName && <div className="faint method-bank">{row.bankName}</div>}
                      </td>
                      <td data-label="Description">{txn.description || '—'}</td>
                      {/* Read off the posting: a Receive reads "Javed → Cash in
                          Hand", a Pay "Cash in Hand → Ali", exactly the way a
                          cheque names who it came from and who it went to. */}
                      <td data-label="From">{row.fromName}</td>
                      <td data-label="To">{row.toName}</td>
                      <td data-label="Cheque #" className="mono mid">{cheque?.chequeNumber ?? '—'}</td>
                      <td data-label="Due Date" className="mid">{cheque ? formatDate(cheque.chequeDate) : '—'}</td>
                      <td data-label="Bank">{row.bankLabel || '—'}</td>
                      <td data-label="Debit" className="num mono pos">{row.debit ? formatMoney(row.debit, cur) : '—'}</td>
                      <td data-label="Credit" className="num mono neg">{row.credit ? formatMoney(row.credit, cur) : '—'}</td>
                      <td data-label="Balance" className={cx('num mono stmt-bal', row.running >= 0 ? 'pos' : 'neg')}>
                        {formatMoney(row.running, cur)}
                      </td>
                      <td data-label="Status" className="mid">
                        {/* Whether the money has actually moved, in plain
                            words. The cheque's own status sits beneath it,
                            because a recorded payment is not a paid one until
                            the cheque clears. */}
                        {(() => {
                          const st = settledState(row);
                          return (
                            <>
                              {st && (
                                <span className={cx('pdc-status', st.tone === 'done' ? 'st-cleared' : 'st-pending')}>
                                  {st.label}
                                </span>
                              )}
                              {row.status && (
                                <div className="faint" style={{ fontSize: 10.5 }}>{row.status}</div>
                              )}
                              {!st && !row.status && <span className="faint">—</span>}
                            </>
                          );
                        })()}
                      </td>
                      <td data-label="Holder">{row.holderLabel || '—'}</td>
                      <td className="no-print actions-cell">
                        <div className="row" style={{ gap: 2, justifyContent: 'flex-end' }}>
                          <button className="btn btn-ghost btn-icon btn-sm" title="Details (Enter)"
                            onClick={(e) => { e.stopPropagation(); setDetail(row); }}>
                            <Icon name="eye" size={14} />
                          </button>
                          {!txn.reversed && (
                            <button className="btn btn-ghost btn-icon btn-sm" title="Reverse — keeps both entries (Shift+Del)"
                              onClick={(e) => { e.stopPropagation(); setToReverse(txn.id); }}>
                              <Icon name="undo" size={14} />
                            </button>
                          )}
                          {/* Edit beside Delete — the two things you reach for
                              when a row is wrong. */}
                          <button className="btn btn-ghost btn-icon btn-sm" title="Edit this entry"
                            onClick={(e) => { e.stopPropagation(); setToEdit(row); }}>
                            <Icon name="settings" size={14} />
                          </button>
                          <button className="btn btn-ghost btn-icon btn-sm del-btn" title="Delete permanently (Del)"
                            onClick={(e) => { e.stopPropagation(); setToDelete(txn.id); }}>
                            <Icon name="trash" size={14} />
                          </button>
                        </div>
                      </td>
                      </>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              {/* Totals for exactly the rows on screen, so filtering to one
                  party or one month totals THAT, not the whole book. */}
              <tfoot>
                <tr className="pdc-total-row">
                  {tradeView ? (
                    <>
                      <td colSpan={2}>Total · {formatNumber(shown.length)} entr{shown.length === 1 ? 'y' : 'ies'}</td>
                      <td className="num mono">{formatNumber(totals.qty)}</td>
                      <td className="num mono"></td>
                      <td></td>
                      <td className="num mono">{formatMoney(totals.amount, cur)}</td>
                      <td className="no-print"></td>
                    </>
                  ) : (
                    <>
                      <td colSpan={4}>Total · {formatNumber(shown.length)} entr{shown.length === 1 ? 'y' : 'ies'}</td>
                      <td className="num mono">{formatNumber(totals.qty)}</td>
                      <td className="num mono"></td>
                      {/* Method, Description, From, To, Cheque #, Due Date, Bank */}
                      <td colSpan={7}></td>
                      <td className="num mono pos">{formatMoney(totals.debit, cur)}</td>
                      <td className="num mono neg">{formatMoney(totals.credit, cur)}</td>
                      <td colSpan={3}></td>
                      <td className="no-print"></td>
                    </>
                  )}
                </tr>
              </tfoot>
            </table>
            {shown.length > limit && (
              <div className="pdc-show-more no-print">
                <span className="faint">
                  Showing the newest {formatNumber(limit)} of {formatNumber(shown.length)}
                </span>
                <button className="btn btn-sm" onClick={() => setLimit((l) => l + 500)}>Show 500 more</button>
                <button className="btn btn-sm btn-ghost" onClick={() => setLimit(Infinity)}>Show all</button>
              </div>
            )}
          </div>
        )}
      </div>

      <PdcForm kind={form} defaultParty={formParty} defaultCheque={formCheque} onClose={() => setForm(null)} />

      <DetailsDrawer
        row={detail}
        onClose={() => setDetail(null)}
        onReverse={(id) => setToReverse(id)}
        onDelete={(id) => setToDelete(id)}
        onPrint={printRow}
        onChequeAction={(id, action) => setChequeAction({ id, action })}
        onEdit={(row) => {
          if (!canEdit(row)) {
            toast.info('This entry cannot be edited — reverse it and post a fresh one.');
            return;
          }
          setDetail(null);
          setToEdit(row);
        }}
        /**
         * Hand a payment on to someone else. A cheque that is still ours to
         * pass on is ENDORSED — one physical cheque, one record for life — so
         * the cheque form opens pre-loaded with it. Anything else moves the
         * balance between the two parties instead.
         */
        onTransfer={(row) => {
          const c = row.cheque;
          const endorsable =
            c && c.direction === 'received' && c.status === 'pending';
          setFormParty(row.txn.partyId ?? '');
          setFormCheque(endorsable ? c!.id : '');
          setForm(endorsable ? 'cheque-transfer' : 'party-transfer');
          setDetail(null);
        }}
      />

      <EditTxnModal row={toEdit} onClose={() => setToEdit(null)} />

      <ChequeActionDialog
        action={chequeAction.action}
        cheque={activeCheque}
        onClose={() => setChequeAction({ id: '', action: null })}
      />

      <ConfirmDialog
        open={!!toReverse}
        title="Reverse this transaction?"
        message="A balanced reversing entry is posted. Both the original and the reversal stay visible in history, and all linked ledgers are corrected together."
        confirmLabel="Reverse"
        danger
        onConfirm={doReverse}
        onCancel={() => setToReverse(null)}
      />

      <ConfirmDialog
        open={!!toDelete}
        title="Delete this entry permanently?"
        message="The entry, its ledger effect and any cheque it created are removed completely — balances update immediately. Nothing is left in the register. The audit trail keeps a record of what was deleted. Use Reverse instead if the entry really happened and you only need to correct it."
        confirmLabel="Delete"
        danger
        onConfirm={doDelete}
        onCancel={() => setToDelete(null)}
      />
    </div>
  );
}
