/**
 * Ali Nawaz PDC — Register projection, search and filters
 *
 * Pure read-side helpers that turn the raw dataset into the rows the Cashbook
 * shows. Every screen and report reads through here, so nothing can compute a
 * balance a different way (spec §31.11, §31.12).
 */

import { byId } from './utils';
import type {
  AccountRef,
  Cheque,
  PdcDataSet,
  PdcLedgerEntry,
  PdcTransaction,
  PdcTxnType,
  RegisterRow,
  SummaryFilter,
} from '@/types/pdc';
import { CASH_ACCOUNT_ID } from '@/types/pdc';
import type { ISODate } from '@/types';
import { bankAccountLabel, holderLabel, isFundsAccount, partyName } from '@/lib/pdcEngine';
import { round2 } from '@/lib/utils';

/**
 * Signed effect of a transaction on combined cash + bank funds. Used for the
 * register's running balance column. A bank transfer nets to zero (money moves
 * between our own accounts), which is why it returns 0 despite being a money
 * type.
 *
 * A REVERSED entry is deliberately NOT skipped. Its reversal is a real posting
 * with its own opposing lines, so the two already cancel; ignoring the original
 * as well would apply the correction twice and leave the running balance
 * showing minus the amount when the true figure is nil.
 */
export function fundsDelta(
  data: PdcDataSet,
  txn: PdcTransaction,
  /** This entry's own lines, when the caller has them grouped already (much faster on a long book). */
  lines: PdcLedgerEntry[] = data.ledger
): number {
  let delta = 0;
  for (const l of lines) {
    if (l.txnId !== txn.id) continue;
    // Only real money counts — nominal (P&L) and cheque-custody accounts don't.
    if (isFundsAccount(l.account)) delta += l.debit - l.credit;
  }
  return round2(delta);
}

// ---------------------------------------------------------------------------
// From → To: where the money (or goods) on a line came from and went to
// ---------------------------------------------------------------------------

/** Both ends of a movement, named the way the user thinks of them. */
export interface Flow {
  from: string;
  to: string;
}

/** The internal accounts, in plain words. */
const INTERNAL_LABEL: Record<string, string> = {
  [CASH_ACCOUNT_ID]: 'Cash in Hand',
  ADJ: 'Adjustment',
  'NOM:SALES': 'Sales',
  'NOM:PURCHASES': 'Purchases',
  'NOM:EXPENSES': 'Expenses',
  'NOM:INCOME': 'Income',
};

const accountKey = (a: AccountRef): string => `${a.kind}:${a.id}`;

/**
 * One account's name. A cheque's custody account is named after the person
 * the cheque belongs to — unless that person is already one end of the
 * movement, in which case "Cheque in Hand" says it without repeating them.
 */
function accountLabel(
  data: PdcDataSet,
  account: AccountRef,
  ctx: { cheques: Map<string, Cheque>; parties: Set<string>; txn?: PdcTransaction }
): string {
  if (account.kind === 'party') return partyName(data, account.id) || '—';
  if (account.kind === 'bank') return bankAccountLabel(data.banks, data.bankAccounts, account.id) || '—';
  if (account.kind === 'ledger') return byId(data.ledgers).get(account.id)?.name ?? '—';

  const custody = /^(PDCI?):(.+)$/.exec(account.id);
  if (custody) {
    const cheque = ctx.cheques.get(custody[2]);
    const issued = custody[1] === 'PDCI';
    if (cheque && !ctx.parties.has(cheque.partyId)) {
      return `${partyName(data, cheque.partyId) || '—'} (cheque)`;
    }
    if (issued) {
      const bank = bankAccountLabel(data.banks, data.bankAccounts, cheque?.bankAccountId);
      return bank ? `${bank} (cheque)` : 'Cheque Issued';
    }
    return 'Cheque in Hand';
  }
  if (account.id === 'NOM:EXPENSES' && ctx.txn?.category?.trim()) return ctx.txn.category.trim();
  return INTERNAL_LABEL[account.id] ?? account.id;
}

const joinNames = (names: string[]): string => [...new Set(names.filter(Boolean))].join(', ');

/** Every ledger line grouped by the transaction it belongs to. */
export function linesByTxn(data: PdcDataSet): Map<string, PdcLedgerEntry[]> {
  const out = new Map<string, PdcLedgerEntry[]>();
  for (const l of data.ledger) {
    const list = out.get(l.txnId);
    if (list) list.push(l);
    else out.set(l.txnId, [l]);
  }
  return out;
}

/**
 * From → To for ONE ledger line, read off the other side of the same posting.
 *
 * In a double entry the value leaves the credited account and arrives in the
 * debited one, so a debit on this line means it came FROM the lines credited
 * alongside it, and a credit means it went TO the lines debited alongside it.
 * Reading the posting itself — rather than a stored "related party" field that
 * older entries never had — names both ends of cash, bank, cheque, sale and
 * transfer lines alike.
 */
export function lineFlow(
  data: PdcDataSet,
  entry: PdcLedgerEntry,
  siblings: PdcLedgerEntry[],
  cheques: Map<string, Cheque>,
  txn?: PdcTransaction
): Flow {
  const self = accountKey(entry.account);
  const inbound = entry.debit > 0;
  let others = siblings.filter(
    (l) => accountKey(l.account) !== self && (inbound ? l.credit > 0 : l.debit > 0)
  );
  // Money that passed through our cash between two parties: each party's line
  // names the cash it went into or came out of, not the other party as well.
  if (entry.account.kind === 'party' && others.some((l) => isFundsAccount(l.account))) {
    others = others.filter((l) => isFundsAccount(l.account));
  }
  const parties = new Set<string>();
  for (const l of [entry, ...others]) if (l.account.kind === 'party') parties.add(l.account.id);
  const ctx = { cheques, parties, txn };

  const selfName = accountLabel(data, entry.account, ctx);
  const other =
    joinNames(others.map((l) => accountLabel(data, l.account, ctx))) ||
    partyName(data, entry.relatedPartyId) ||
    bankAccountLabel(data.banks, data.bankAccounts, entry.relatedBankAccountId) ||
    '—';
  return inbound ? { from: other, to: selfName } : { from: selfName, to: other };
}

/**
 * From → To for a WHOLE transaction: every account it took value out of, and
 * every account it put value into. An account that nets to nothing (in and
 * straight back out) is neither end.
 */
export function txnFlow(
  data: PdcDataSet,
  txn: PdcTransaction,
  lines: PdcLedgerEntry[],
  cheques: Map<string, Cheque>
): Flow {
  const net = new Map<string, { account: AccountRef; n: number }>();
  const parties = new Set<string>();
  for (const l of lines) {
    const k = accountKey(l.account);
    const cur = net.get(k) ?? { account: l.account, n: 0 };
    cur.n += l.debit - l.credit;
    net.set(k, cur);
    if (l.account.kind === 'party') parties.add(l.account.id);
  }
  const ctx = { cheques, parties, txn };
  const ends = (sign: 1 | -1) =>
    joinNames([...net.values()]
      .filter((v) => v.n * sign > 0.005)
      .map((v) => accountLabel(data, v.account, ctx)));
  return { from: ends(-1) || '—', to: ends(1) || '—' };
}

/** Debit / credit totals for a transaction, from its ledger lines. */
/**
 * How a transaction was paid, in plain words — with the bank named when one was
 * involved. Derived once here so the register, the details drawer, every ledger
 * and the reports all say the same thing.
 */
export function paymentMethodOf(
  data: PdcDataSet,
  txn: PdcTransaction
): { method: string; bankName: string } {
  const accId = txn.fromBankAccountId || txn.toBankAccountId;
  const bankName = accId
    ? bankAccountLabel(data.banks, data.bankAccounts, accId)
    : '';

  // A cheque entry is a cheque, whatever else is set.
  if (txn.chequeId) {
    const cheque = byId(data.cheques).get(txn.chequeId);
    const drawer = cheque
      ? byId(data.banks).get(cheque.bankId)?.name ?? ''
      : '';
    return { method: 'Cheque', bankName: bankName || drawer };
  }

  // Explicitly recorded on newer entries.
  if (txn.paymentMethod) {
    const label = txn.paymentMethod.charAt(0).toUpperCase() + txn.paymentMethod.slice(1);
    return { method: label, bankName };
  }

  // Older entries predate paymentMethod — infer it so history still reads well.
  if (accId) return { method: 'Bank', bankName };
  switch (txn.type) {
    case 'Sale':
    case 'Purchase':
      return { method: txn.settlement === 'cash' ? 'Cash' : 'Credit', bankName };
    case 'Cash Received':
    case 'Cash Paid':
    case 'Expense':
    case 'Income':
      return { method: 'Cash', bankName };
    case 'Debit Adjustment':
      return { method: 'Debit', bankName };
    case 'Credit Adjustment':
      return { method: 'Credit', bankName };
    case 'Bank Transfer':
      return { method: 'Bank', bankName };
    default:
      return { method: '—', bankName };
  }
}

/**
 * Debit / credit shown on a register row.
 *
 * A balanced posting always has total debit === total credit, so summing every
 * line would print the same figure in both columns and tell the reader nothing.
 * Instead the register reports the entry's effect on the accounts the user
 * actually cares about:
 *
 *   • if the entry moves cash or bank, show that movement
 *     (money in → Debit, money out → Credit)
 *   • otherwise show its effect on the party's balance
 *     (party owes more → Debit, we owe more → Credit)
 *
 * That makes Debit and Credit mutually exclusive on a row, which is how a
 * cash book is read.
 */
export function txnTotals(
  data: PdcDataSet,
  txnId: string,
  /** This entry's own lines, when the caller has them grouped already (much faster on a long book). */
  lines: PdcLedgerEntry[] = data.ledger,
  txn?: PdcTransaction
): { debit: number; credit: number } {
  let funds = 0;
  let party = 0;
  let fundsIn = 0;
  let fundsOut = 0;
  for (const l of lines) {
    if (l.txnId !== txnId) continue;
    if (isFundsAccount(l.account)) {
      funds += l.debit - l.credit;
      fundsIn += l.debit;
      fundsOut += l.credit;
    } else if (l.account.kind === 'party') party += l.debit - l.credit;
  }
  // Money that came in from one party and went straight out to another: show
  // both the cash in and the cash out, rather than a net of nothing.
  if (funds === 0 && party === 0 && fundsIn > 0 && fundsIn === fundsOut
      && (txn ?? byId(data.transactions).get(txnId))?.otherPartyId) {
    return { debit: round2(fundsIn), credit: round2(fundsOut) };
  }
  const net = funds !== 0 ? funds : party;
  return {
    debit: net > 0 ? round2(net) : 0,
    credit: net < 0 ? round2(-net) : 0,
  };
}

/**
 * Build the full register in DISPLAY order (newest first) with a running
 * cash+bank balance accumulated chronologically, so each row carries the
 * balance as at that row.
 */
export function buildRegister(data: PdcDataSet): RegisterRow[] {
  const chrono = [...data.transactions].sort(
    (a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt
  );
  const chequeById = new Map(data.cheques.map((c) => [c.id, c]));
  const byTxn = linesByTxn(data);

  // Start from the money that already existed before any transaction — the
  // bank accounts' opening balances. Starting at zero would make the Balance
  // column disagree with the "Total Money" card by exactly that amount.
  let running = data.bankAccounts.reduce((sum, a) => sum + a.openingBalance, 0);
  const rows: RegisterRow[] = chrono.map((txn) => {
    const lines = byTxn.get(txn.id) ?? [];
    running += fundsDelta(data, txn, lines);
    const { debit, credit } = txnTotals(data, txn.id, lines, txn);
    const cheque = txn.chequeId ? chequeById.get(txn.chequeId) : undefined;
    const flow = txnFlow(data, txn, lines, chequeById);
    return {
      txn,
      debit,
      credit,
      running: round2(running),
      cheque,
      partyName: partyName(data, txn.partyId),
      toPartyName: partyName(data, txn.toPartyId),
      fromName: flow.from,
      toName: flow.to,
      bankLabel: bankAccountLabel(
        data.banks,
        data.bankAccounts,
        txn.fromBankAccountId || txn.toBankAccountId
      ),
      status: cheque?.status,
      holderLabel: cheque ? holderLabel(data, cheque.holder) : '',
      ...paymentMethodOf(data, txn),
    };
  });

  return rows.reverse();
}

/**
 * For a money entry, which way the money went — in the plain words the client
 * records in: an entry is made only AFTER the money has moved, so every
 * payment out is simply "Paid" and every payment in is simply "Received".
 * Trades (sales and purchases) move goods, not money, so they carry no status.
 */
export function settledState(
  row: RegisterRow
): { label: string; tone: 'done' | 'waiting' } | null {
  const t = row.txn;
  if (t.type === 'Cash Paid' || t.type === 'PDC Issued' || t.type === 'Cheque Endorsement') {
    return { label: 'Paid', tone: 'done' };
  }
  // A cheque clearing only moves money already received into the bank, so it
  // is not "Received" a second time.
  if (t.type === 'Cash Received' || t.type === 'PDC Received') {
    return { label: 'Received', tone: 'done' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Paid & Received — every completed payment, out and in
// ---------------------------------------------------------------------------

/** One completed payment: who, how much, when, and how. */
export interface Payment {
  txnId: string;
  reference: string;
  date: ISODate;
  partyId: string;
  partyName: string;
  amount: number;
  method: string;
  chequeNumber?: string;
  description?: string;
  /** The party's balance right after this entry, as its own ledger shows it. */
  balanceAfter: number;
}

/**
 * Every party's balance right after each entry — the same running figure its
 * ledger shows on that line, so a list of payments can show it too.
 * Keyed by `partyId|txnId`.
 */
export function balanceAfterEach(data: PdcDataSet): Map<string, number> {
  const running = new Map<string, number>();
  for (const p of data.parties) running.set(p.id, p.openingBalance);
  const out = new Map<string, number>();
  const lines = data.ledger
    .filter((l) => l.account.kind === 'party')
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
  for (const l of lines) {
    const next = round2((running.get(l.account.id) ?? 0) + l.debit - l.credit);
    running.set(l.account.id, next);
    out.set(`${l.account.id}|${l.txnId}`, next);
  }
  return out;
}

/** Entry types that move money to or from a party. */
const PAYMENT_TYPES: PdcTxnType[] = [
  'Cash Received', 'Cash Paid', 'PDC Received', 'PDC Issued', 'Cheque Endorsement',
];

/**
 * Every completed payment, split into Received (money that came in from a
 * party) and Paid (money that went out to a party).
 *
 * Read from each party's own ledger line, so an entry that passed between two
 * parties gives one Received (from the first) and one Paid (to the second) —
 * each party sees its own side, and no amount is counted twice. A reversed
 * entry, and a cheque that bounced, was returned or was cancelled, is not a
 * completed payment and is left out.
 */
export function paidAndReceived(
  data: PdcDataSet,
  range: { from?: ISODate; to?: ISODate } = {}
): { received: Payment[]; paid: Payment[] } {
  const txnById = new Map(data.transactions.map((t) => [t.id, t]));
  const chequeById = new Map(data.cheques.map((c) => [c.id, c]));
  const received: Payment[] = [];
  const paid: Payment[] = [];
  const after = balanceAfterEach(data);
  for (const l of data.ledger) {
    if (l.account.kind !== 'party') continue;
    const t = txnById.get(l.txnId);
    if (!t || t.reversed || !PAYMENT_TYPES.includes(t.type)) continue;
    if (range.from && t.date < range.from) continue;
    if (range.to && t.date > range.to) continue;
    const c = l.chequeId ? chequeById.get(l.chequeId) : undefined;
    if (c && ['bounced', 'returned', 'cancelled'].includes(c.status)) continue;
    const p: Omit<Payment, 'amount'> = {
      txnId: t.id,
      reference: t.reference,
      date: t.date,
      partyId: l.account.id,
      partyName: partyName(data, l.account.id) || '—',
      method: c ? 'Cheque' : paymentMethodOf(data, t).method,
      chequeNumber: c?.chequeNumber,
      description: t.description,
      balanceAfter: after.get(`${l.account.id}|${t.id}`) ?? 0,
    };
    if (l.credit > 0) received.push({ ...p, amount: round2(l.credit) });
    if (l.debit > 0) paid.push({ ...p, amount: round2(l.debit) });
  }
  const byDate = (a: Payment, b: Payment) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference);
  return { received: received.sort(byDate), paid: paid.sort(byDate) };
}

/** Received from, and paid to, each party — totals and entry counts. */
export interface PartyPayments {
  received: number;
  paid: number;
  receivedCount: number;
  paidCount: number;
}

export function paymentsByParty(
  data: PdcDataSet,
  range: { from?: ISODate; to?: ISODate } = {}
): Map<string, PartyPayments> {
  const out = new Map<string, PartyPayments>();
  for (const p of data.parties) out.set(p.id, { received: 0, paid: 0, receivedCount: 0, paidCount: 0 });
  const { received, paid } = paidAndReceived(data, range);
  for (const x of received) {
    const r = out.get(x.partyId); if (!r) continue;
    r.received = round2(r.received + x.amount); r.receivedCount++;
  }
  for (const x of paid) {
    const r = out.get(x.partyId); if (!r) continue;
    r.paid = round2(r.paid + x.amount); r.paidCount++;
  }
  return out;
}

/** One party's payments in a sentence. */
export function paymentsSentence(name: string, p: PartyPayments | undefined, money: (n: number) => string): string {
  if (!p || (!p.received && !p.paid)) return `No payments with ${name} yet`;
  const parts: string[] = [];
  if (p.received) parts.push(`Received ${money(p.received)} from ${name}`);
  if (p.paid) parts.push(`Paid ${money(p.paid)} to ${name}`);
  return parts.join(' · ');
}

/**
 * Totals for a set of register rows — what the Cash Book prints in its totals
 * row and its Total Quantity card.
 *
 * Both sides of a cancellation are excluded: the REVERSED entry and the
 * REVERSAL that undid it. Skipping only the reversed one would leave the
 * reversal's own amount and quantity in the figures, so a cancelled sale would
 * still appear to have sold something.
 */
export function rowTotals(rows: RegisterRow[]): {
  qty: number; amount: number; debit: number; credit: number; count: number;
} {
  let qty = 0, amount = 0, debit = 0, credit = 0, count = 0;
  for (const r of rows) {
    if (r.txn.reversed || r.txn.type === 'Reversal') continue;
    count++;
    if (r.txn.quantity !== undefined) qty += r.txn.quantity;
    amount += r.txn.amount;
    debit += r.debit;
    credit += r.credit;
  }
  return {
    qty: round2(qty), amount: round2(amount),
    debit: round2(debit), credit: round2(credit), count,
  };
}

// ---------------------------------------------------------------------------
// Search (spec §2)
// ---------------------------------------------------------------------------

/**
 * One search box across every field an accountant might recall: party, cheque
 * number, bank, reference, amount, dates, description, status and type.
 */
export function matchesSearch(row: RegisterRow, raw: string): boolean {
  const q = raw.trim().toLowerCase();
  if (!q) return true;
  const c = row.cheque;
  const haystack = [
    row.txn.reference,
    row.txn.type,
    row.txn.description,
    row.txn.itemName,
    row.txn.category,
    row.txn.date,
    row.partyName,
    row.toPartyName,
    row.fromName,
    row.toName,
    row.bankLabel,
    row.method,
    row.bankName,
    row.holderLabel,
    row.status,
    c?.chequeNumber,
    c?.chequeDate,
    c?.drawerName,
    c?.accountNumber,
    c?.branch,
    String(row.txn.amount),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  // Every whitespace-separated term must appear, so "ahmed 1001" narrows.
  return q.split(/\s+/).every((term) => haystack.includes(term));
}

// ---------------------------------------------------------------------------
// Filters (spec §2)
// ---------------------------------------------------------------------------

export interface RegisterFilters {
  search: string;
  /** 'all' or a payment method: Cash / Bank / Credit / Debit / Cheque. */
  method: string;
  /** Summary-card filter. */
  card: SummaryFilter;
  /** Transaction type, or 'all'. */
  type: PdcTxnType | 'all';
  status: string;
  partyId: string;
  bankAccountId: string;
  from: string;
  to: string;
}

export const EMPTY_FILTERS: RegisterFilters = {
  search: '',
  method: 'all',
  card: 'all',
  type: 'all',
  status: 'all',
  partyId: '',
  bankAccountId: '',
  from: '',
  to: '',
};

/** Does a cheque count as still outstanding? */
function isLive(c: Cheque): boolean {
  return c.status === 'pending' || c.status === 'deposited' || c.status === 'presented';
}

function matchesCard(row: RegisterRow, card: SummaryFilter, today: ISODate): boolean {
  const c = row.cheque;
  switch (card) {
    case 'all': return true;
    case 'receivable': return row.txn.type === 'PDC Received' || row.txn.type === 'Debit Adjustment';
    case 'payable': return row.txn.type === 'PDC Issued' || row.txn.type === 'Credit Adjustment';
    // Exactly the payments the Received / Paid cards add up: completed ones
    // only (not reversed, no bounced cheque), and a two-party entry under
    // both, since it is received from one party and paid to the other.
    case 'received':
    case 'paid': {
      const t = row.txn;
      if (t.reversed || t.type === 'Reversal') return false;
      if (row.cheque && ['bounced', 'returned', 'cancelled'].includes(row.cheque.status)) return false;
      const label = settledState(row)?.label;
      const want = card === 'received' ? 'Received' : 'Paid';
      return label === want || (!!t.otherPartyId && !!label);
    }
    case 'pending-received': return !!c && c.direction === 'received' && isLive(c);
    case 'pending-issued': return !!c && c.direction === 'issued' && isLive(c);
    case 'due-today': return !!c && isLive(c) && c.chequeDate === today;
    case 'overdue': return !!c && isLive(c) && c.chequeDate < today;
    case 'cleared': return c?.status === 'cleared';
    case 'bounced': return c?.status === 'bounced';
    case 'cash': return row.txn.type === 'Cash Received' || row.txn.type === 'Cash Paid';
    case 'bank': return row.txn.type === 'Bank Transfer' || !!row.txn.fromBankAccountId || !!row.txn.toBankAccountId;
    case 'sales': return row.txn.type === 'Sale';
    case 'purchases': return row.txn.type === 'Purchase';
    case 'expenses': return row.txn.type === 'Expense' || row.txn.type === 'Income';
  }
}

export function applyFilters(
  rows: RegisterRow[],
  f: RegisterFilters,
  today: ISODate
): RegisterRow[] {
  return rows.filter((row) => {
    if (!matchesCard(row, f.card, today)) return false;
    if (f.type !== 'all' && row.txn.type !== f.type) return false;
    if (f.method !== 'all' && row.method.toLowerCase() !== f.method.toLowerCase()) return false;
    if (f.status !== 'all' && row.status !== f.status) return false;
    if (f.partyId && row.txn.partyId !== f.partyId && row.txn.toPartyId !== f.partyId
        && row.txn.otherPartyId !== f.partyId) return false;
    if (
      f.bankAccountId &&
      row.txn.fromBankAccountId !== f.bankAccountId &&
      row.txn.toBankAccountId !== f.bankAccountId &&
      row.cheque?.bankAccountId !== f.bankAccountId
    ) return false;
    if (f.from && row.txn.date < f.from) return false;
    if (f.to && row.txn.date > f.to) return false;
    if (!matchesSearch(row, f.search)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// What I gave a party and what I got from them, in plain words
// ---------------------------------------------------------------------------

/**
 * Everything that has passed between the business and one party, split the
 * way the owner thinks about it: what I GAVE them (goods sold, money or
 * cheques paid) and what I GOT from them (money or cheques received, goods
 * bought). Balance = Gave − Got, so the three figures always add up.
 */
export interface PartyDealings {
  /** Goods sold to them. */
  goodsSold: number;
  /** Money and cheques paid to them (plus any other debit). */
  moneyGiven: number;
  /** Money and cheques received from them (plus any other credit). */
  moneyGot: number;
  /** Goods bought from them. */
  goodsBought: number;
  /** Cheques they gave that have not cleared yet — part of moneyGot. */
  chequesPending: number;
  gave: number;
  got: number;
  /** Positive: they will pay me. Negative: I will pay them. */
  balance: number;
}

export function partyDealings(data: PdcDataSet): Map<string, PartyDealings> {
  const typeOf = new Map(data.transactions.map((t) => [t.id, t.type]));
  const out = new Map<string, PartyDealings>();
  for (const p of data.parties) {
    out.set(p.id, {
      goodsSold: 0, moneyGiven: Math.max(p.openingBalance, 0),
      moneyGot: Math.max(-p.openingBalance, 0), goodsBought: 0,
      chequesPending: 0, gave: 0, got: 0, balance: 0,
    });
  }
  for (const l of data.ledger) {
    if (l.account.kind !== 'party') continue;
    const d = out.get(l.account.id);
    if (!d) continue;
    const type = typeOf.get(l.txnId);
    if (l.debit) {
      if (type === 'Sale') d.goodsSold += l.debit; else d.moneyGiven += l.debit;
    }
    if (l.credit) {
      if (type === 'Purchase') d.goodsBought += l.credit; else d.moneyGot += l.credit;
    }
  }
  for (const c of data.cheques) {
    if (c.direction !== 'received' || !['pending', 'deposited', 'presented'].includes(c.status)) continue;
    const d = out.get(c.partyId);
    if (d) d.chequesPending += c.amount - (c.allocatedAmount || 0);
  }
  for (const d of out.values()) {
    d.goodsSold = round2(d.goodsSold); d.moneyGiven = round2(d.moneyGiven);
    d.moneyGot = round2(d.moneyGot); d.goodsBought = round2(d.goodsBought);
    d.chequesPending = round2(d.chequesPending);
    d.gave = round2(d.goodsSold + d.moneyGiven);
    d.got = round2(d.moneyGot + d.goodsBought);
    d.balance = round2(d.gave - d.got);
  }
  return out;
}

/** The balance as one plain sentence: who pays whom, and how much. */
export function whoPays(name: string, balance: number, money: (n: number) => string): string {
  if (Math.abs(balance) < 0.5) return `All settled with ${name}`;
  return balance > 0
    ? `${name} will pay you ${money(balance)}`
    : `You will pay ${name} ${money(-balance)}`;
}

// ---------------------------------------------------------------------------
// Party ledger (spec §5)
// ---------------------------------------------------------------------------

export interface PartyLedgerRow {
  entry: PdcLedgerEntry;
  txn?: PdcTransaction;
  cheque?: Cheque;
  running: number;
  relatedName: string;
  bankLabel: string;
  /** Where the value on this line came from, and where it went. */
  from: string;
  to: string;
}

/**
 * A party's ledger with a running receivable(+)/payable(−) balance, oldest
 * first for accumulation then reversed for display.
 */
export function buildPartyLedger(
  data: PdcDataSet,
  partyId: string
): { rows: PartyLedgerRow[]; balance: number } {
  const party = byId(data.parties).get(partyId);
  const entries = data.ledger
    .filter((l) => l.account.kind === 'party' && l.account.id === partyId)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const txnById = new Map(data.transactions.map((t) => [t.id, t]));
  const chequeById = new Map(data.cheques.map((c) => [c.id, c]));
  const byTxn = linesByTxn(data);

  let running = party?.openingBalance ?? 0;
  const rows: PartyLedgerRow[] = entries.map((entry) => {
    running += entry.debit - entry.credit;
    const txn = txnById.get(entry.txnId);
    return {
      entry,
      txn,
      cheque: entry.chequeId ? chequeById.get(entry.chequeId) : undefined,
      running: round2(running),
      ...lineFlow(data, entry, byTxn.get(entry.txnId) ?? [], chequeById, txn),
      relatedName: partyName(data, entry.relatedPartyId),
      bankLabel: bankAccountLabel(data.banks, data.bankAccounts, entry.relatedBankAccountId),
    };
  });

  return { rows: rows.reverse(), balance: round2(running) };
}

/** A bank account's ledger, same shape as the party ledger. */
export function buildBankLedger(
  data: PdcDataSet,
  bankAccountId: string
): { rows: PartyLedgerRow[]; balance: number } {
  const account = byId(data.bankAccounts).get(bankAccountId);
  const entries = data.ledger
    .filter((l) => l.account.kind === 'bank' && l.account.id === bankAccountId)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const txnById = new Map(data.transactions.map((t) => [t.id, t]));
  const chequeById = new Map(data.cheques.map((c) => [c.id, c]));
  const byTxn = linesByTxn(data);

  let running = account?.openingBalance ?? 0;
  const rows: PartyLedgerRow[] = entries.map((entry) => {
    running += entry.debit - entry.credit;
    const txn = txnById.get(entry.txnId);
    return {
      entry,
      txn,
      cheque: entry.chequeId ? chequeById.get(entry.chequeId) : undefined,
      running: round2(running),
      ...lineFlow(data, entry, byTxn.get(entry.txnId) ?? [], chequeById, txn),
      relatedName: partyName(data, entry.relatedPartyId),
      bankLabel: '',
    };
  });

  return { rows: rows.reverse(), balance: round2(running) };
}

/**
 * Cash in hand, broken down by where it came from and what it went on.
 *
 * Every entry touching physical cash lands here automatically: it reads the
 * same ledger lines the balance itself is replayed from, so there is no second
 * list that could fall out of step.
 */
export interface CashLedgerView {
  /** Every cash movement, newest first for the screen. */
  rows: PartyLedgerRow[];
  /** Cash in hand right now. */
  balance: number;
  /** Everything that came in. */
  totalIn: number;
  /** Everything that went out. */
  totalOut: number;
  breakdown: {
    fromSales: number;
    fromReceive: number;
    fromOther: number;
    forPurchases: number;
    forPay: number;
    forExpenses: number;
    forOther: number;
  };
}

/** The cash account's ledger, with totals in and out. */
export function buildCashLedger(data: PdcDataSet): CashLedgerView {
  const entries = data.ledger
    .filter((l) => l.account.kind === 'cash' && l.account.id === CASH_ACCOUNT_ID)
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);

  const txnById = new Map(data.transactions.map((t) => [t.id, t]));
  const chequeById = new Map(data.cheques.map((c) => [c.id, c]));
  const byTxn = linesByTxn(data);

  let running = 0;
  let totalIn = 0;
  let totalOut = 0;
  const b = {
    fromSales: 0, fromReceive: 0, fromOther: 0,
    forPurchases: 0, forPay: 0, forExpenses: 0, forOther: 0,
  };

  const rows: PartyLedgerRow[] = entries.map((entry) => {
    // On the cash account a debit is money IN and a credit is money OUT.
    running += entry.debit - entry.credit;
    totalIn += entry.debit;
    totalOut += entry.credit;

    const txn = txnById.get(entry.txnId);
    const type = txn?.type;
    if (entry.debit > 0) {
      if (type === 'Sale') b.fromSales += entry.debit;
      else if (type === 'Cash Received' || (type === 'Cash Paid' && txn?.otherPartyId)) b.fromReceive += entry.debit;
      else b.fromOther += entry.debit;
    }
    if (entry.credit > 0) {
      if (type === 'Purchase') b.forPurchases += entry.credit;
      else if (type === 'Cash Paid' || (type === 'Cash Received' && txn?.otherPartyId)) b.forPay += entry.credit;
      else if (type === 'Expense') b.forExpenses += entry.credit;
      else b.forOther += entry.credit;
    }

    return {
      entry,
      txn,
      cheque: entry.chequeId ? chequeById.get(entry.chequeId) : undefined,
      running: round2(running),
      ...lineFlow(data, entry, byTxn.get(entry.txnId) ?? [], chequeById, txn),
      relatedName: partyName(data, entry.relatedPartyId),
      bankLabel: bankAccountLabel(data.banks, data.bankAccounts, entry.relatedBankAccountId),
    };
  });

  return {
    rows: rows.reverse(),
    balance: round2(running),
    totalIn: round2(totalIn),
    totalOut: round2(totalOut),
    breakdown: {
      fromSales: round2(b.fromSales),
      fromReceive: round2(b.fromReceive),
      fromOther: round2(b.fromOther),
      forPurchases: round2(b.forPurchases),
      forPay: round2(b.forPay),
      forExpenses: round2(b.forExpenses),
      forOther: round2(b.forOther),
    },
  };
}

// ---------------------------------------------------------------------------
// Receivable / payable views (spec §11, §12)
// ---------------------------------------------------------------------------

export interface ChequeRow {
  cheque: Cheque;
  partyName: string;
  bankName: string;
  holderLabel: string;
  /** Days until the cheque date; negative when overdue. */
  daysToDue: number;
  remaining: number;
}

function daysBetween(a: ISODate, b: ISODate): number {
  const ms = new Date(b).getTime() - new Date(a).getTime();
  return Math.round(ms / 86400000);
}

export function buildChequeRows(
  data: PdcDataSet,
  direction: 'received' | 'issued',
  today: ISODate
): ChequeRow[] {
  return data.cheques
    .filter((c) => c.direction === direction)
    .sort((a, b) => a.chequeDate.localeCompare(b.chequeDate))
    .map((cheque) => ({
      cheque,
      partyName: partyName(data, cheque.partyId),
      bankName: byId(data.banks).get(cheque.bankId)?.name ?? '—',
      holderLabel: holderLabel(data, cheque.holder),
      daysToDue: daysBetween(today, cheque.chequeDate),
      remaining: round2(cheque.amount - (cheque.allocatedAmount || 0)),
    }));
}

// ---------------------------------------------------------------------------
// Dashboard alerts (spec §24)
// ---------------------------------------------------------------------------

export interface PdcAlert {
  kind: 'due-today' | 'due-tomorrow' | 'overdue' | 'due-week' | 'bounced' | 'unallocated' | 'low-balance';
  severity: 'info' | 'warn' | 'danger';
  message: string;
  count: number;
  amount: number;
}

export function buildAlerts(data: PdcDataSet, today: ISODate): PdcAlert[] {
  const alerts: PdcAlert[] = [];
  const live = data.cheques.filter(isLive);

  const bucket = (test: (c: Cheque) => boolean) => {
    const list = live.filter(test);
    return { count: list.length, amount: round2(list.reduce((s, c) => s + c.amount, 0)) };
  };

  const overdue = bucket((c) => c.chequeDate < today);
  if (overdue.count) {
    alerts.push({ kind: 'overdue', severity: 'danger', count: overdue.count, amount: overdue.amount,
      message: `${overdue.count} overdue cheque${overdue.count > 1 ? 's' : ''}` });
  }

  const dueToday = bucket((c) => c.chequeDate === today);
  if (dueToday.count) {
    alerts.push({ kind: 'due-today', severity: 'warn', count: dueToday.count, amount: dueToday.amount,
      message: `${dueToday.count} cheque${dueToday.count > 1 ? 's' : ''} due today` });
  }

  const tomorrow = new Date(new Date(today).getTime() + 86400000).toISOString().slice(0, 10);
  const dueTomorrow = bucket((c) => c.chequeDate === tomorrow);
  if (dueTomorrow.count) {
    alerts.push({ kind: 'due-tomorrow', severity: 'info', count: dueTomorrow.count, amount: dueTomorrow.amount,
      message: `${dueTomorrow.count} cheque${dueTomorrow.count > 1 ? 's' : ''} due tomorrow` });
  }

  const week = new Date(new Date(today).getTime() + 7 * 86400000).toISOString().slice(0, 10);
  const dueWeek = bucket((c) => c.chequeDate > tomorrow && c.chequeDate <= week);
  if (dueWeek.count) {
    alerts.push({ kind: 'due-week', severity: 'info', count: dueWeek.count, amount: dueWeek.amount,
      message: `${dueWeek.count} cheque${dueWeek.count > 1 ? 's' : ''} due within 7 days` });
  }

  const bounced = data.cheques.filter((c) => c.status === 'bounced' && !c.replacedByChequeId);
  if (bounced.length) {
    alerts.push({ kind: 'bounced', severity: 'danger', count: bounced.length,
      amount: round2(bounced.reduce((s, c) => s + c.amount, 0)),
      message: `${bounced.length} bounced cheque${bounced.length > 1 ? 's' : ''} need action` });
  }

  const unallocated = data.cheques.filter(
    (c) => c.direction === 'received' && c.status === 'pending' && (c.allocatedAmount || 0) === 0
  );
  if (unallocated.length) {
    alerts.push({ kind: 'unallocated', severity: 'info', count: unallocated.length,
      amount: round2(unallocated.reduce((s, c) => s + c.amount, 0)),
      message: `${unallocated.length} received cheque${unallocated.length > 1 ? 's' : ''} not yet allocated` });
  }

  return alerts;
}

/**
 * Bank accounts whose balance can't cover the issued cheques due against them
 * in the next 7 days (spec §24).
 */
export function lowBalanceAccounts(
  data: PdcDataSet,
  balances: Map<string, number>,
  today: ISODate
): Array<{ accountId: string; label: string; balance: number; upcoming: number }> {
  const week = new Date(new Date(today).getTime() + 7 * 86400000).toISOString().slice(0, 10);
  const out: Array<{ accountId: string; label: string; balance: number; upcoming: number }> = [];

  for (const acc of data.bankAccounts) {
    const upcoming = data.cheques
      .filter(
        (c) =>
          c.direction === 'issued' &&
          c.bankAccountId === acc.id &&
          isLive(c) &&
          c.chequeDate <= week
      )
      .reduce((s, c) => s + c.amount, 0);
    const balance = balances.get(acc.id) ?? 0;
    if (upcoming > 0 && balance < upcoming) {
      out.push({
        accountId: acc.id,
        label: bankAccountLabel(data.banks, data.bankAccounts, acc.id),
        balance: round2(balance),
        upcoming: round2(upcoming),
      });
    }
  }
  return out;
}
