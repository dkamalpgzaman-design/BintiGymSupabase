import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGymSheetsDataPayload,
  calculateDailySummaryForSpecificDate,
  extractSpreadsheetIdFromInput,
  parseCleanCurrencyAmount,
} from './sheetsSync';
import { computeDashboardFromCollections } from './domain';

test('extractSpreadsheetIdFromInput extracts Google Sheet ID from full URL or raw ID', () => {
  assert.equal(
    extractSpreadsheetIdFromInput('https://docs.google.com/spreadsheets/d/1AbC_dEfGhI-JkLmN123/edit#gid=0'),
    '1AbC_dEfGhI-JkLmN123'
  );
  assert.equal(extractSpreadsheetIdFromInput('  1AbC_dEfGhI-JkLmN123  '), '1AbC_dEfGhI-JkLmN123');
});

test('parseCleanCurrencyAmount handles currency prefixes and invalid values safely', () => {
  assert.equal(parseCleanCurrencyAmount('$50.50'), 50.5);
  assert.equal(parseCleanCurrencyAmount('B$12.25'), 12.25);
  assert.equal(parseCleanCurrencyAmount('invalid'), 0);
  assert.equal(parseCleanCurrencyAmount(null), 0);
});

test('calculateDailySummaryForSpecificDate computes payment in/out and net balances', () => {
  const summary = calculateDailySummaryForSpecificDate(
    '2026-09-05',
    [
      { timestamp: '2026-09-05T09:00:00+08:00', category: 'Membership', amount: 50, paymentMethod: 'Cash' },
      { timestamp: '2026-09-05T10:00:00+08:00', category: 'Walk-In', amount: 10, paymentMethod: 'BIBD QuickPay' },
      { timestamp: '2026-09-05T11:00:00+08:00', category: 'PT Payout', amount: 15, paymentMethod: 'Cash' },
    ],
    [
      { timestamp: '2026-09-05T12:00:00+08:00', category: 'Utilities', amount: 20, paymentMethod: 'Cash' },
    ],
    [
      { timestamp: '2026-09-05T10:00:00+08:00', memberId: 'GUEST', plan: 'Walk-In Pass' },
    ],
    []
  );

  assert.equal(summary.newMembershipCount, 1);
  assert.equal(summary.walkInCount, 1);
  assert.equal(summary.cashIn, 50);
  assert.equal(summary.bibdIn, 10);
  assert.equal(summary.totalIncomeIn, 60);
  assert.equal(summary.cashOut, 35); // 20 expense + 15 PT payout
  assert.equal(summary.netCash, 15);
  assert.equal(summary.netDaily, 25);
});

test('buildGymSheetsDataPayload builds all 6 structured tabs', () => {
  const dashboard = computeDashboardFromCollections(
    '2026-09-05',
    [{ memberId: 'MEM-100001', name: 'Ali', phone: '8712345', plan: 'Monthly', startDate: '2026-09-01', endDate: '2026-10-01', status: 'Active' }],
    [{ id: 'a1', timestamp: '2026-09-05T09:00:00+08:00', name: 'Ali', phone: '8712345', plan: 'Monthly', status: 'Active' }],
    [{ id: 's1', timestamp: '2026-09-05T09:05:00+08:00', category: 'POS', customer: 'Water', paymentMethod: 'Cash', amount: 2 }],
    [{ id: 'e1', timestamp: '2026-09-05T09:10:00+08:00', category: 'Supplies', description: 'Soap', paymentMethod: 'Cash', amount: 5 }]
  );

  const payload = buildGymSheetsDataPayload(dashboard);
  assert.equal(payload.sheets.length, 6);
  assert.deepEqual(
    payload.sheets.map((s) => s.sheetName),
    ['Daily Summary', 'Monthly Summary', 'Sales Log', 'Check-In Log', 'Members Directory', 'Expenses Log']
  );
  assert.equal(payload.sheets[2].values.length, 2); // header + 1 sale
});
