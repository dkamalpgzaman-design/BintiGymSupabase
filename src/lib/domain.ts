import {
  AttendanceRecord,
  DashboardData,
  GymDataStore,
  Member,
  PTDetail,
  RegisteredStaff,
  StaffShift,
} from '../types';

export const BRUNEI_TIMEZONE = 'Asia/Brunei';

export function getBruneiTodayIsoDate(dateObj?: Date): string {
  const d = dateObj || new Date();
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: BRUNEI_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(d);
}

export function getBruneiFormattedTime(dateObj?: Date, includeSeconds = false): string {
  const d = dateObj || new Date();
  return d.toLocaleTimeString('en-US', {
    timeZone: BRUNEI_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: includeSeconds ? '2-digit' : undefined,
    hour12: true,
  });
}

export function getBruneiFormattedTime24(dateObj?: Date, includeSeconds = true): string {
  const d = dateObj || new Date();
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: BRUNEI_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: includeSeconds ? '2-digit' : undefined,
    hour12: false,
  });
  return formatter.format(d);
}

export function makeBruneiTimestamp(targetDate?: string, dateObj?: Date): string {
  const d = dateObj || new Date();
  const dateStr = targetDate || getBruneiTodayIsoDate(d);
  const timeStr = getBruneiFormattedTime24(d, true);
  return `${dateStr}T${timeStr}+08:00`;
}

/**
 * Returns UTC ISO bounds covering a given Brunei (UTC+8) YYYY-MM-DD date (plus a +/- 1 day buffer if requested)
 * for indexed range queries on `occurred_at` timestamptz columns.
 */
export function buildBruneiDateWindowBounds(targetDateStr: string, bufferDays = 0): { minIso: string; maxIso: string } {
  const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(targetDateStr)
    ? targetDateStr
    : getBruneiTodayIsoDate();
  const startBrunei = new Date(`${cleanDate}T00:00:00+08:00`);
  const endBrunei = new Date(`${cleanDate}T23:59:59.999+08:00`);
  const bufferMs = Math.max(0, bufferDays) * 24 * 60 * 60 * 1000;
  return {
    minIso: new Date(startBrunei.getTime() - bufferMs).toISOString(),
    maxIso: new Date(endBrunei.getTime() + bufferMs).toISOString(),
  };
}

export function toIsoTimestampString(val: any): string {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') return val;
  if (typeof val === 'number') return new Date(val).toISOString();
  if (val instanceof Date) return val.toISOString();
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {}
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000 + (val.nanoseconds || 0) / 1000000).toISOString();
  }
  return String(val);
}

export function parseToDate(val: any): Date {
  if (val instanceof Date) return val;
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate();
    } catch {}
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000 + (val.nanoseconds || 0) / 1000000);
  }
  const str = String(val || '').trim();
  if (!str) return new Date();
  if (str.endsWith('Z') || str.endsWith('z') || /[+-]\d{2}:?\d{2}$/.test(str)) {
    return new Date(str);
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(str)) {
    return new Date(`${str}+08:00`);
  }
  return new Date(str);
}

export function getRecordDateStr(rawTimestamp: any): string {
  if (!rawTimestamp) return '';

  if (typeof rawTimestamp?.toDate === 'function') {
    try {
      return getBruneiTodayIsoDate(rawTimestamp.toDate());
    } catch {}
  }
  if (typeof rawTimestamp?.seconds === 'number') {
    return getBruneiTodayIsoDate(new Date(rawTimestamp.seconds * 1000 + (rawTimestamp.nanoseconds || 0) / 1000000));
  }
  if (rawTimestamp instanceof Date) {
    return isNaN(rawTimestamp.getTime()) ? '' : getBruneiTodayIsoDate(rawTimestamp);
  }
  if (typeof rawTimestamp === 'number') {
    const d = new Date(rawTimestamp);
    return isNaN(d.getTime()) ? '' : getBruneiTodayIsoDate(d);
  }

  const str = String(rawTimestamp).trim();
  if (!str) return '';

  if (str.endsWith('Z') || str.endsWith('z') || /[+-]\d{2}:?\d{2}$/.test(str)) {
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      return getBruneiTodayIsoDate(d);
    }
  }

  const dateMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    return dateMatch[1];
  }

  const fallbackDate = new Date(str);
  if (!isNaN(fallbackDate.getTime())) {
    return getBruneiTodayIsoDate(fallbackDate);
  }

  return '';
}

export function isSameDate(rawTimestamp: any, targetDateStr: string): boolean {
  if (!rawTimestamp || !targetDateStr) return false;
  const recordDate = getRecordDateStr(rawTimestamp);
  const target = targetDateStr.trim().split('T')[0];
  return recordDate === target;
}

export function getMemberStatus(
  endDateStr: string,
  referenceDateStr?: string
): 'Active' | 'Expiring Soon' | 'Expired' {
  if (!endDateStr) return 'Active';
  try {
    const refStr = referenceDateStr || getBruneiTodayIsoDate();
    const refDate = new Date(`${refStr}T00:00:00Z`);
    const expDate = new Date(`${endDateStr}T00:00:00Z`);
    if (isNaN(refDate.getTime()) || isNaN(expDate.getTime())) return 'Active';

    const diffDays = Math.round((expDate.getTime() - refDate.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays < 0) return 'Expired';
    if (diffDays <= 7) return 'Expiring Soon';
    return 'Active';
  } catch {
    return 'Active';
  }
}

export function calculateRenewalEndDate(
  currentEndDate: string | undefined,
  planType: string,
  todayStr: string = getBruneiTodayIsoDate()
): string {
  const baseStr =
    currentEndDate && /^\d{4}-\d{2}-\d{2}$/.test(currentEndDate) && currentEndDate >= todayStr
      ? currentEndDate
      : todayStr;
  const baseDate = new Date(`${baseStr}T00:00:00Z`);
  if (isNaN(baseDate.getTime())) {
    return todayStr;
  }

  const lower = (planType || '').toLowerCase();
  if (lower.includes('year') || lower.includes('annual')) {
    baseDate.setUTCFullYear(baseDate.getUTCFullYear() + 1);
  } else if (lower.includes('week')) {
    baseDate.setUTCDate(baseDate.getUTCDate() + 7);
  } else {
    baseDate.setUTCMonth(baseDate.getUTCMonth() + 1);
  }
  return baseDate.toISOString().split('T')[0];
}

export function normalizeStoreKey(businessName?: string): string {
  const name = businessName || 'Binti Gym';
  const clean = name.trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
  return clean || 'binti_gym';
}

export function normalizePhoneNumber(phone: string): string {
  if (!phone) return '';
  const clean = phone.trim();
  const digits = clean.replace(/\D/g, '');
  if (!digits) return clean.toLowerCase();

  if (digits.startsWith('673') && digits.length > 3) {
    return digits.slice(3);
  }
  if (digits.startsWith('0') && digits.length > 1) {
    return digits.slice(1);
  }
  return digits;
}

export function getPhoneQueryVariants(rawPhone: string): string[] {
  const cleanRaw = (rawPhone || '').trim();
  if (!cleanRaw) return [];
  const variants = new Set<string>();

  variants.add(cleanRaw);
  variants.add(cleanRaw.toLowerCase());

  const digits = cleanRaw.replace(/\D/g, '');
  if (digits) {
    variants.add(digits);
    const normalized = normalizePhoneNumber(cleanRaw);
    if (normalized) variants.add(normalized);
    if (!digits.startsWith('673')) {
      variants.add('673' + normalized);
      variants.add('+673' + normalized);
      variants.add('+673 ' + normalized);
    }
    variants.add('0' + normalized);
  }
  return Array.from(variants).filter(Boolean).slice(0, 10);
}

export function matchesFullPhoneNumber(registeredPhone: string, inputPhone: string): boolean {
  if (!registeredPhone || !inputPhone) return false;

  const cleanReg = registeredPhone.trim().toLowerCase();
  const cleanIn = inputPhone.trim().toLowerCase();
  if (cleanReg === cleanIn) return true;

  const regDigits = cleanReg.replace(/\D/g, '');
  const inDigits = cleanIn.replace(/\D/g, '');

  if (regDigits && inDigits) {
    if (regDigits === inDigits) return true;
    const stripPrefix = (d: string) => {
      if (d.startsWith('673') && d.length > 3) return d.slice(3);
      if (d.startsWith('0') && d.length > 1) return d.slice(1);
      return d;
    };
    const regStripped = stripPrefix(regDigits);
    const inStripped = stripPrefix(inDigits);
    if (regStripped && inStripped && regStripped === inStripped) {
      return true;
    }
  }

  const regAlpha = cleanReg.replace(/[^a-z0-9]/g, '');
  const inAlpha = cleanIn.replace(/[^a-z0-9]/g, '');
  return Boolean(regAlpha && inAlpha && regAlpha === inAlpha);
}

export function generateMemberCode(): string {
  return 'MEM-' + Math.floor(100000 + Math.random() * 900000);
}

export function parsePTCustomer(customerStr: string): { clientName: string; trainer: string; sessions: string } {
  try {
    const cust = (customerStr || '').toString();
    let clientName = '';
    let trainer = '';
    let sessions = '';

    const trainerMatch = cust.match(/Trainer:\s*([^|,]+)/i);
    const clientMatch = cust.match(/Client:\s*([^|,]+)/i);

    if (trainerMatch) trainer = trainerMatch[1].trim();
    if (clientMatch) clientName = clientMatch[1].trim();

    const sessionsMatch = cust.match(/(\d+\s*session[s]?|session[s]?:?\s*[^|]+)/i);
    if (sessionsMatch) sessions = sessionsMatch[0].trim();

    if (!clientName || !trainer) {
      if (cust.includes('|')) {
        const parts = cust.split('|').map((p) => p.trim());
        if (!clientName) clientName = parts[0] || '';
        for (let i = 1; i < parts.length; i++) {
          const p = parts[i];
          if (/^trainer:/i.test(p)) trainer = p.split(':').slice(1).join(':').trim();
          else if (/session/i.test(p)) sessions = p;
          else if (!clientName) clientName = p;
        }
      } else {
        const m = cust.match(/^(.*)\s*\(Trainer:\s*(.*)\)$/i);
        if (m) {
          clientName = clientName || m[1].trim();
          trainer = trainer || m[2].trim();
        } else {
          const t = cust.match(/Trainer:\s*([^|,;]+)/i);
          if (t) trainer = trainer || t[1].trim();
          clientName = clientName || cust.replace(/Trainer:.*$/i, '').replace(/\|/g, '').trim();
        }
      }
    }

    return { clientName, trainer, sessions };
  } catch {
    return { clientName: customerStr || '', trainer: '', sessions: '' };
  }
}

export function computeDashboardFromCollections(
  targetDateStr: string,
  members: Member[],
  attendance: any[],
  sales: any[],
  expenses: any[],
  staffList: RegisteredStaff[] = [],
  activeShift: StaffShift | null = null,
  staffPin: string = '',
  availableStores: string[] = ['Binti Gym']
): DashboardData {
  let totalRevenue = 0;
  let totalExpenses = 0;
  let posSalesTotal = 0;
  let classSalesTotal = 0;
  let ptSalesTotal = 0;
  let ptPayoutTotal = 0;
  let walkInSalesTotal = 0;
  let membershipSalesTotal = 0;
  let checkinCount = 0;
  let expiringCount = 0;

  let cashIn = 0;
  let cashOut = 0;
  let baiduriIn = 0;
  let bibdIn = 0;
  let couponIn = 0;
  let couponOut = 0;

  const todaySales: any[] = [];
  const todayExpenses: any[] = [];
  const todayAttendance: AttendanceRecord[] = [];
  const membersList: Member[] = [];
  const ptDetails: PTDetail[] = [];

  for (const m of members) {
    const status = getMemberStatus(m.endDate, targetDateStr);
    if (status === 'Expiring Soon' || status === 'Expired') {
      expiringCount++;
    }
    membersList.push({
      id: m.id,
      memberId: m.memberId,
      name: m.name,
      phone: m.phone,
      phoneNormalized: m.phoneNormalized,
      plan: m.plan,
      startDate: m.startDate,
      endDate: m.endDate,
      status,
      registeredStore: m.registeredStore,
    });
  }

  for (const s of sales) {
    if (isSameDate(s.timestamp, targetDateStr)) {
      const d = parseToDate(s.timestamp);
      const category = s.category || '';
      const customer = s.customer || '';
      const paymentRaw = s.paymentMethod || s.payment || '';
      const payment = paymentRaw.trim().toLowerCase();
      const amount = Number(s.amount) || 0;

      totalRevenue += amount;
      if (/pos|sauna/i.test(category)) posSalesTotal += amount;
      else if (/class/i.test(category)) classSalesTotal += amount;
      else if (/pt|personal/i.test(category)) ptSalesTotal += amount;
      else if (/walk-?in/i.test(category)) walkInSalesTotal += amount;
      else if (/membership|renew/i.test(category)) membershipSalesTotal += amount;

      if (payment.includes('cash')) cashIn += amount;
      else if (payment.includes('baiduri') || payment.includes('card')) baiduriIn += amount;
      else if (payment.includes('bibd') || payment.includes('online')) bibdIn += amount;
      else if (payment.includes('coupon') || payment.includes('voucher')) couponIn += amount;

      todaySales.push({
        id: s.id,
        timestamp: s.timestamp,
        time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
        category,
        customer,
        phone: s.phone || '',
        payment: paymentRaw,
        amount,
        staff: s.staff || 'Duty Staff',
      });

      if (/pt|personal/i.test(category)) {
        const parsed = parsePTCustomer(customer);
        ptDetails.push({
          time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
          trainer: parsed.trainer || s.trainerName || '',
          client: parsed.clientName || s.clientName || '',
          sessions: parsed.sessions || s.sessions || '',
          amount,
        });
      }
    }
  }

  for (const e of expenses) {
    if (isSameDate(e.timestamp, targetDateStr)) {
      const d = parseToDate(e.timestamp);
      const category = e.category || '';
      const description = e.description || '';
      const paymentRaw = e.paymentMethod || e.payment || '';
      const payment = paymentRaw.trim().toLowerCase();
      const amount = Number(e.amount) || 0;

      totalExpenses += amount;
      if (/pt payout/i.test(category)) ptPayoutTotal += amount;
      if (payment.includes('cash')) cashOut += amount;
      else if (payment.includes('coupon') || payment.includes('voucher')) couponOut += amount;

      todayExpenses.push({
        id: e.id,
        timestamp: e.timestamp,
        time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
        category,
        description,
        payment: paymentRaw,
        amount,
        staff: e.staff || 'Duty Staff',
      });
    }
  }

  for (const a of attendance) {
    if (isSameDate(a.timestamp, targetDateStr)) {
      const d = parseToDate(a.timestamp);
      checkinCount++;
      todayAttendance.push({
        id: a.id,
        timestamp: a.timestamp,
        time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
        memberId: a.memberId,
        name: a.name || 'Guest',
        phone: a.phone || '-',
        plan: a.plan || '-',
        status: a.status || 'Active',
        storeName: a.storeName,
      });
    }
  }

  const parseTimestampMs = (ts?: string): number => {
    if (!ts) return 0;
    const time = parseToDate(ts).getTime();
    return isNaN(time) ? 0 : time;
  };

  todaySales.sort((a, b) => parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp));
  todayExpenses.sort((a, b) => parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp));
  todayAttendance.sort((a, b) => parseTimestampMs(b.timestamp) - parseTimestampMs(a.timestamp));

  membersList.sort((a, b) => {
    const timeA = a.startDate ? new Date(a.startDate).getTime() : 0;
    const timeB = b.startDate ? new Date(b.startDate).getTime() : 0;
    return timeB - timeA;
  });

  const storeData: GymDataStore = {
    members: membersList,
    attendance,
    sales,
    expenses,
    registeredStaff: staffList,
    activeShift,
    staffPin,
    availableStores,
  };

  return {
    totalRevenue,
    totalExpenses,
    netIncome: totalRevenue - totalExpenses,
    posSalesTotal,
    classSalesTotal,
    ptSalesTotal,
    ptPayoutTotal,
    walkInSalesTotal,
    membershipSalesTotal,
    checkinCount,
    expiringCount,
    todayAttendance,
    todaySales,
    todayExpenses,
    members: membersList,
    cashIn,
    cashOut,
    baiduriIn,
    bibdIn,
    couponIn,
    couponOut,
    ptDetails,
    viewDate: targetDateStr,
    lastSyncedAt: Date.now(),
    store: storeData,
  };
}

export function resolveRealtimeChannelName(
  businessName: string,
  sessionStoreSlug?: string | null
): string {
  const canonicalSlug = (sessionStoreSlug || '').trim().toLowerCase();
  const slug = canonicalSlug || normalizeStoreKey(businessName);
  return `branch:${slug}`;
}

export function computeSyncHealthStatus(params: {
  isOnline: boolean;
  isSupabaseConfigured: boolean;
  hasSession: boolean;
  realtimeSubscribed: boolean;
  lastFetchOk: boolean;
}): 'connected' | 'reconnecting' | 'offline' {
  if (!params.isOnline) return 'offline';
  if (!params.isSupabaseConfigured || !params.hasSession) {
    return params.lastFetchOk ? 'connected' : 'reconnecting';
  }
  if (params.realtimeSubscribed && params.lastFetchOk) {
    return 'connected';
  }
  return 'reconnecting';
}
