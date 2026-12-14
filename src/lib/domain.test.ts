import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBruneiDateWindowBounds,
  calculateRenewalEndDate,
  computeDashboardFromCollections,
  computeSyncHealthStatus,
  generateMemberCode,
  getMemberStatus,
  getPhoneQueryVariants,
  getRecordDateStr,
  isSameDate,
  matchesFullPhoneNumber,
  normalizePhoneNumber,
  normalizeStoreKey,
  parsePTCustomer,
  resolveRealtimeChannelName,
} from './domain';

test('normalizeStoreKey creates predictable SQL-safe slugs', () => {
  assert.equal(normalizeStoreKey('Binti Gym'), 'binti_gym');
  assert.equal(normalizeStoreKey('  Binti Gym - Kiulap! '), 'binti_gym___kiulap_');
  assert.equal(normalizeStoreKey(''), 'binti_gym');
});

test('phone normalization handles Brunei +673 and leading zero consistently', () => {
  assert.equal(normalizePhoneNumber('+673 871-2345'), '8712345');
  assert.equal(normalizePhoneNumber('08712345'), '8712345');
  assert.equal(normalizePhoneNumber('8712345'), '8712345');
  assert.equal(matchesFullPhoneNumber('+673 871-2345', '8712345'), true);
  assert.equal(matchesFullPhoneNumber('8712345', '8712346'), false);
  const variants = getPhoneQueryVariants('8712345');
  assert.ok(variants.includes('8712345'));
  assert.ok(variants.includes('+6738712345'));
});

test('Brunei date parsing and date window bounds align to UTC+8', () => {
  // 2026-09-05 00:30:00 +08:00 is 2026-09-04T16:30:00Z in UTC
  const bruneiMidnightPlus30 = '2026-09-04T16:30:00.000Z';
  assert.equal(getRecordDateStr(bruneiMidnightPlus30), '2026-09-05');
  assert.equal(isSameDate(bruneiMidnightPlus30, '2026-09-05'), true);
  assert.equal(isSameDate(bruneiMidnightPlus30, '2026-09-04'), false);

  const bounds = buildBruneiDateWindowBounds('2026-09-05', 0);
  assert.equal(bounds.minIso, '2026-09-04T16:00:00.000Z');
  assert.equal(bounds.maxIso, '2026-09-05T15:59:59.999Z');
});

test('getMemberStatus computes Active, Expiring Soon, and Expired accurately', () => {
  assert.equal(getMemberStatus('2026-09-20', '2026-09-05'), 'Active');
  assert.equal(getMemberStatus('2026-09-12', '2026-09-05'), 'Expiring Soon');
  assert.equal(getMemberStatus('2026-09-05', '2026-09-05'), 'Expiring Soon');
  assert.equal(getMemberStatus('2026-09-04', '2026-09-05'), 'Expired');
});

test('calculateRenewalEndDate extends active memberships and resets expired ones from today', () => {
  assert.equal(calculateRenewalEndDate('2026-09-20', 'Standard Monthly', '2026-09-05'), '2026-10-20');
  assert.equal(calculateRenewalEndDate('2026-08-01', 'Standard Monthly', '2026-09-05'), '2026-10-05');
  assert.equal(calculateRenewalEndDate('2026-09-05', 'VIP Yearly', '2026-09-05'), '2027-09-05');
  assert.equal(calculateRenewalEndDate('2026-09-05', 'Weekly Pass', '2026-09-05'), '2026-09-12');
});

test('parsePTCustomer extracts client, trainer, and sessions cleanly', () => {
  const parsed = parsePTCustomer('Client: Ahmad Daniel | Trainer: Coach Alex | 5 Sessions');
  assert.equal(parsed.clientName, 'Ahmad Daniel');
  assert.equal(parsed.trainer, 'Coach Alex');
  assert.equal(parsed.sessions, '5 Sessions');
});

test('generateMemberCode produces consistent MEM-XXXXXX format', () => {
  const code = generateMemberCode();
  assert.match(code, /^MEM-\d{6}$/);
});

test('computeDashboardFromCollections aggregates revenue, expenses, payment channels, and attendance by date', () => {
  const members = [
    { memberId: 'MEM-100001', name: 'A', phone: '8711111', plan: 'Monthly', startDate: '2026-09-01', endDate: '2026-09-30', status: 'Active' as const },
    { memberId: 'MEM-100002', name: 'B', phone: '8722222', plan: 'Monthly', startDate: '2026-08-01', endDate: '2026-09-01', status: 'Expired' as const },
  ];
  const attendance = [
    { id: 'att-1', timestamp: '2026-09-05T09:00:00+08:00', name: 'A', phone: '8711111', plan: 'Monthly', status: 'Active' },
    { id: 'att-old', timestamp: '2026-09-04T09:00:00+08:00', name: 'B', phone: '8722222', plan: 'Monthly', status: 'Active' },
  ];
  const sales = [
    { id: 's-1', timestamp: '2026-09-05T10:00:00+08:00', category: 'POS', customer: 'Water', paymentMethod: 'Cash', amount: 5 },
    { id: 's-2', timestamp: '2026-09-05T11:00:00+08:00', category: 'Walk-In', customer: 'Guest', paymentMethod: 'BIBD QuickPay', amount: 10 },
    { id: 's-3', timestamp: '2026-09-05T12:00:00+08:00', category: 'Personal Training', customer: 'Client: A | Trainer: Alex | 5 Sessions', paymentMethod: 'Baiduri Card', amount: 150 },
    { id: 's-old', timestamp: '2026-09-04T12:00:00+08:00', category: 'Membership', customer: 'Old', paymentMethod: 'Cash', amount: 50 },
  ];
  const expenses = [
    { id: 'e-1', timestamp: '2026-09-05T13:00:00+08:00', category: 'Utilities', description: 'Ice', paymentMethod: 'Cash', amount: 12 },
    { id: 'e-2', timestamp: '2026-09-05T14:00:00+08:00', category: 'PT Payout', description: 'Coach Alex', paymentMethod: 'Cash', amount: 40 },
  ];

  const dash = computeDashboardFromCollections('2026-09-05', members, attendance, sales, expenses);
  assert.equal(dash.totalRevenue, 165);
  assert.equal(dash.totalExpenses, 52);
  assert.equal(dash.netIncome, 113);
  assert.equal(dash.posSalesTotal, 5);
  assert.equal(dash.walkInSalesTotal, 10);
  assert.equal(dash.ptSalesTotal, 150);
  assert.equal(dash.ptPayoutTotal, 40);
  assert.equal(dash.cashIn, 5);
  assert.equal(dash.cashOut, 52);
  assert.equal(dash.bibdIn, 10);
  assert.equal(dash.baiduriIn, 150);
  assert.equal(dash.checkinCount, 1);
  assert.equal(dash.expiringCount, 1);
  assert.equal(dash.ptDetails.length, 1);
  assert.equal(dash.ptDetails[0].trainer, 'Alex');
});

test('resolveRealtimeChannelName prefers canonical session slug and normalizes display names', () => {
  assert.equal(resolveRealtimeChannelName('Binti Gym', 'binti_gym'), 'branch:binti_gym');
  assert.equal(resolveRealtimeChannelName('Binti Gym!', null), 'branch:binti_gym_');
  assert.equal(resolveRealtimeChannelName('Binti Gym', 'KIULAP_BRANCH'), 'branch:kiulap_branch');
});

test('computeSyncHealthStatus accurately reflects network, session, and realtime WebSocket state', () => {
  assert.equal(
    computeSyncHealthStatus({
      isOnline: false,
      isSupabaseConfigured: true,
      hasSession: true,
      realtimeSubscribed: true,
      lastFetchOk: true,
    }),
    'offline'
  );
  assert.equal(
    computeSyncHealthStatus({
      isOnline: true,
      isSupabaseConfigured: true,
      hasSession: true,
      realtimeSubscribed: false,
      lastFetchOk: true,
    }),
    'reconnecting'
  );
  assert.equal(
    computeSyncHealthStatus({
      isOnline: true,
      isSupabaseConfigured: true,
      hasSession: true,
      realtimeSubscribed: true,
      lastFetchOk: true,
    }),
    'connected'
  );
  assert.equal(
    computeSyncHealthStatus({
      isOnline: true,
      isSupabaseConfigured: false,
      hasSession: false,
      realtimeSubscribed: false,
      lastFetchOk: true,
    }),
    'connected'
  );
});
