import {
  getSupabaseClient,
  isSupabaseConfigured,
  getTerminalAuthSession,
  setTerminalAuthSession,
  clearTerminalAuthSession,
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
} from './supabase';
import {
  BRUNEI_TIMEZONE,
  buildBruneiDateWindowBounds,
  calculateRenewalEndDate,
  computeDashboardFromCollections,
  computeSyncHealthStatus,
  generateMemberCode,
  getBruneiFormattedTime,
  getBruneiFormattedTime24,
  getBruneiTodayIsoDate,
  getMemberStatus,
  getPhoneQueryVariants,
  getRecordDateStr,
  isSameDate,
  makeBruneiTimestamp,
  matchesFullPhoneNumber,
  normalizePhoneNumber,
  normalizeStoreKey,
  parsePTCustomer,
  parseToDate,
  resolveRealtimeChannelName,
  toIsoTimestampString,
} from './domain';
import {
  AttendanceRecord,
  CheckInResponse,
  DashboardData,
  GymDataStore,
  Member,
  RegisteredStaff,
  SpreadsheetInfo,
  StaffShift,
} from '../types';

export {
  BRUNEI_TIMEZONE,
  getBruneiTodayIsoDate,
  getBruneiFormattedTime,
  getBruneiFormattedTime24,
  makeBruneiTimestamp,
  parseToDate,
  getRecordDateStr,
  isSameDate,
  getMemberStatus,
  parsePTCustomer,
  normalizeStoreKey,
  normalizePhoneNumber,
  getPhoneQueryVariants,
  matchesFullPhoneNumber,
  toIsoTimestampString,
  computeDashboardFromCollections,
};

export interface SyncEventPayload {
  deviceId?: string;
  type?:
    | 'checkin'
    | 'walkin'
    | 'pos'
    | 'class'
    | 'pt'
    | 'membership'
    | 'shift'
    | 'expense'
    | 'reset'
    | 'expired'
    | 'blocked'
    | 'info';
  title?: string;
  message?: string;
  timestamp?: string;
  timestampMs?: number;
  memberName?: string;
  memberId?: string;
  paymentMethod?: string;
  amount?: number;
}

export type { GymDataStore };

export interface PaginatedMembersParams {
  page?: number;
  pageSize?: number;
  search?: string;
  statusFilter?: 'all' | 'active' | 'expiring' | 'expired';
  forceRefresh?: boolean;
}

export interface PaginatedMembersResult {
  members: Member[];
  totalCount: number;
  page: number;
  pageSize: number;
  statusCounts?: {
    total: number;
    active: number;
    expiring: number;
    expired: number;
  };
}

export interface AttendanceQueryParams {
  stores?: string[];
  startDate?: string;
  endDate?: string;
  page?: number;
  pageSize?: number;
}

// =====================================================================
// Device & Non-Secret Display State Helpers (zero secrets stored in LS)
// =====================================================================
let cachedDeviceId: string | null = null;

export function getDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  try {
    let stored = localStorage.getItem('gym_device_id');
    if (!stored) {
      stored = 'dev_' + Math.random().toString(36).substring(2, 9) + '_' + Date.now().toString(36);
      localStorage.setItem('gym_device_id', stored);
    }
    cachedDeviceId = stored;
    return stored;
  } catch {
    cachedDeviceId = 'dev_' + Math.random().toString(36).substring(2, 9);
    return cachedDeviceId;
  }
}

export function getStoredBusinessName(): string {
  try {
    return localStorage.getItem('current_business_name') || 'Binti Gym';
  } catch {
    return 'Binti Gym';
  }
}

// Legacy compatibility: PINs are verified server-side and no longer stored in localStorage
export function getStoredBusinessPin(): string {
  return '';
}

export function getStoredActiveShift(businessName?: string): StaffShift | null {
  try {
    const key = normalizeStoreKey(businessName);
    const stored = localStorage.getItem(`gym_active_shift_${key}`);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (parsed && typeof parsed === 'object' && parsed.staffName) {
        return parsed;
      }
    }
  } catch {}
  return null;
}

export function saveStoredActiveShift(shift: StaffShift | null, businessName?: string) {
  try {
    const key = normalizeStoreKey(businessName);
    if (shift) {
      localStorage.setItem(`gym_active_shift_${key}`, JSON.stringify(shift));
    } else {
      localStorage.removeItem(`gym_active_shift_${key}`);
    }
  } catch {}
}

// =====================================================================
// Retry / Resilience Helper (Bounded Exponential Backoff)
// =====================================================================
async function withBoundedRetry<T>(fn: () => Promise<T>, maxRetries = 2, baseDelayMs = 300): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || '').toLowerCase();
      const nonRetryable =
        msg.includes('unauthorized') ||
        msg.includes('invalid') ||
        msg.includes('not found') ||
        msg.includes('permission') ||
        msg.includes('duplicate');
      if (nonRetryable || attempt === maxRetries) {
        throw err;
      }
      await new Promise((res) => setTimeout(res, baseDelayMs * Math.pow(2, attempt)));
    }
  }
  throw lastError;
}

// =====================================================================
// In-Memory Cache & Active Subscriptions Registry
// =====================================================================
interface ActiveSubscription {
  businessName: string;
  refresh: () => void;
  updateMembers: (updater: (prev: Member[]) => Member[]) => void;
  emit: (event?: SyncEventPayload, isRemote?: boolean) => void;
}
const activeSubscriptions = new Set<ActiveSubscription>();

let cachedMembersList: Member[] | null = null;
let cachedMembersTimestamp = 0;
const MEMBERS_CACHE_TTL_MS = 2 * 60 * 1000;

const membersPageCache = new Map<string, { ts: number; data: PaginatedMembersResult }>();

export function invalidateMembersCache() {
  cachedMembersList = null;
  cachedMembersTimestamp = 0;
  membersPageCache.clear();
}

export function updateMemberInCache(updated: Partial<Member> & { memberId: string }) {
  membersPageCache.clear();
  if (!cachedMembersList) return;
  const clean = (updated.memberId || '').trim().toLowerCase();
  const idx = cachedMembersList.findIndex((m) => (m.memberId || '').trim().toLowerCase() === clean);
  if (idx >= 0) {
    cachedMembersList[idx] = { ...cachedMembersList[idx], ...updated };
  } else {
    cachedMembersList.unshift(updated as Member);
  }
}

export function removeMemberFromCache(memberId: string) {
  membersPageCache.clear();
  if (!cachedMembersList) return;
  const clean = (memberId || '').trim().toLowerCase();
  cachedMembersList = cachedMembersList.filter((m) => (m.memberId || '').trim().toLowerCase() !== clean);
}

// =====================================================================
// Local Preview Adapter (ONLY active when Supabase env vars are unset)
// Allows immediate UI testing & offline browser verification without inventing keys.
// =====================================================================
const PREVIEW_STORAGE_KEY = 'bintigym_preview_db_v1';

interface PreviewBranchData {
  slug: string;
  name: string;
  pinHash: string;
  attendance: any[];
  sales: any[];
  expenses: any[];
  staff: RegisteredStaff[];
  shifts: (StaffShift & { status?: string })[];
  activeShift: StaffShift | null;
  spreadsheet?: SpreadsheetInfo | null;
  webhookUrl?: string | null;
}

interface PreviewDatabase {
  stores: Record<string, PreviewBranchData>;
  members: Member[];
}

async function hashPreviewPin(pin: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const encoded = new TextEncoder().encode(`bintigym_local:${pin.trim()}`);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    }
  } catch {}
  return `plain:${pin.trim()}`;
}

function buildDefaultPreviewSeed(businessName = 'Binti Gym', pinHash = ''): PreviewDatabase {
  const todayStr = getBruneiTodayIsoDate();
  const dToday = new Date();
  const shiftDate = (days: number) => {
    const d = new Date(dToday);
    d.setDate(d.getDate() + days);
    return getBruneiTodayIsoDate(d);
  };
  const makeIso = (hhmm: string) => `${todayStr}T${hhmm}:00+08:00`;
  const slug = normalizeStoreKey(businessName);

  const demoShift: StaffShift = {
    id: `shift-demo-1`,
    staffName: 'System Admin',
    shiftTitle: 'Morning Duty Shift',
    startTime: getBruneiFormattedTime(dToday),
    startTimestamp: Date.now(),
    startingFloat: 100,
    notes: 'Demo duty shift',
  };

  const members: Member[] = [
    { memberId: 'MEM-100241', name: 'Ahmad Daniel', phone: '8712345', phoneNormalized: '8712345', plan: 'Standard Monthly', startDate: shiftDate(-30), endDate: shiftDate(30), status: 'Active', registeredStore: businessName },
    { memberId: 'MEM-204891', name: 'Siti Nurhaliza', phone: '8823456', phoneNormalized: '8823456', plan: 'Student Monthly', startDate: shiftDate(-30), endDate: shiftDate(5), status: 'Expiring Soon', registeredStore: businessName },
    { memberId: 'MEM-309123', name: 'Markus Vance', phone: '8934567', phoneNormalized: '8934567', plan: 'Standard Monthly', startDate: shiftDate(-60), endDate: shiftDate(-10), status: 'Expired', registeredStore: businessName },
    { memberId: 'MEM-401928', name: 'Jessica Tan', phone: '8765432', phoneNormalized: '8765432', plan: 'Standard Monthly', startDate: shiftDate(-30), endDate: shiftDate(30), status: 'Active', registeredStore: businessName },
    { memberId: 'MEM-501192', name: 'Hajah Maryam', phone: '8899112', phoneNormalized: '8899112', plan: 'VIP Yearly', startDate: shiftDate(-30), endDate: shiftDate(335), status: 'Active', registeredStore: businessName },
    { memberId: 'MEM-602819', name: 'Mohammad Razi', phone: '8776655', phoneNormalized: '8776655', plan: 'Standard Monthly', startDate: shiftDate(-30), endDate: shiftDate(30), status: 'Active', registeredStore: businessName },
    { memberId: 'MEM-703412', name: 'Kevin Lim', phone: '8654321', phoneNormalized: '8654321', plan: 'Student Monthly', startDate: shiftDate(-30), endDate: shiftDate(4), status: 'Expiring Soon', registeredStore: businessName },
    { memberId: 'MEM-804923', name: 'Dayang Faridah', phone: '8991234', phoneNormalized: '8991234', plan: 'Standard Monthly', startDate: shiftDate(-30), endDate: shiftDate(30), status: 'Active', registeredStore: businessName },
  ];

  return {
    members,
    stores: {
      [slug]: {
        slug,
        name: businessName,
        pinHash,
        activeShift: demoShift,
        shifts: [{ ...demoShift, status: 'active' }],
        staff: [
          { id: 'STF-101', name: 'System Admin', phone: '8000000', pin: '', registeredAt: new Date().toISOString() },
          { id: 'STF-102', name: 'Coach Alex', phone: '8111222', pin: '', registeredAt: new Date().toISOString() },
        ],
        attendance: [
          { id: 'att-demo-1', timestamp: makeIso('08:30'), memberId: 'MEM-100241', name: 'Ahmad Daniel', phone: '8712345', plan: 'Standard Monthly', status: 'Active', storeName: businessName },
          { id: 'att-demo-2', timestamp: makeIso('09:15'), memberId: 'MEM-401928', name: 'Jessica Tan', phone: '8765432', plan: 'Standard Monthly', status: 'Active', storeName: businessName },
          { id: 'att-demo-3', timestamp: makeIso('10:00'), memberId: 'GUEST', name: 'Michael Lee', phone: '8123456', plan: 'Walk-In Pass', status: 'Active', storeName: businessName },
        ],
        sales: [
          { id: 'sale-demo-1', timestamp: makeIso('08:45'), category: 'POS', customer: 'Energy Bar & Mineral Water', paymentMethod: 'Cash', amount: 8, staff: 'System Admin' },
          { id: 'sale-demo-2', timestamp: makeIso('09:30'), category: 'POS', customer: 'Whey Protein Shake 600ml', paymentMethod: 'BIBD QuickPay', amount: 5.5, staff: 'System Admin' },
          { id: 'sale-demo-3', timestamp: makeIso('10:00'), category: 'Walk-In', customer: 'Michael Lee (Walk-In Pass)', paymentMethod: 'Cash', amount: 10, staff: 'System Admin' },
          { id: 'sale-demo-4', timestamp: makeIso('11:00'), category: 'Personal Training', customer: 'Client: Ahmad Daniel | Trainer: Coach Alex | 5 Sessions', paymentMethod: 'Baiduri Card', amount: 150, staff: 'System Admin' },
          { id: 'sale-demo-5', timestamp: makeIso('13:15'), category: 'Class', customer: 'HIIT Bootcamp (Dayang Faridah + 2 Guests)', paymentMethod: 'BIBD QuickPay', amount: 24, staff: 'System Admin' },
          { id: 'sale-demo-6', timestamp: makeIso('15:00'), category: 'Membership', customer: 'Jessica Tan - Standard Monthly Renewal', paymentMethod: 'Cash', amount: 50, staff: 'System Admin' },
        ],
        expenses: [
          { id: 'exp-demo-1', timestamp: makeIso('10:30'), category: 'Utilities', description: 'Mineral Water & Filter Restock', paymentMethod: 'Cash', amount: 35, staff: 'System Admin' },
          { id: 'exp-demo-2', timestamp: makeIso('14:00'), category: 'Maintenance', description: 'Gym Sanitizer & Towel Supplies', paymentMethod: 'Cash', amount: 25, staff: 'System Admin' },
        ],
      },
    },
  };
}

function loadPreviewDb(): PreviewDatabase {
  try {
    const raw = localStorage.getItem(PREVIEW_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.stores) {
        return parsed as PreviewDatabase;
      }
    }
  } catch {}
  const seeded = buildDefaultPreviewSeed('Binti Gym');
  savePreviewDb(seeded);
  return seeded;
}

function savePreviewDb(db: PreviewDatabase): void {
  try {
    localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(db));
  } catch {}
}

function ensurePreviewBranch(db: PreviewDatabase, businessName: string): PreviewBranchData {
  const cleanName = (businessName || 'Binti Gym').trim();
  const slug = normalizeStoreKey(cleanName);
  if (!db.stores[slug]) {
    db.stores[slug] = {
      slug,
      name: cleanName,
      pinHash: '',
      attendance: [],
      sales: [],
      expenses: [],
      staff: [],
      shifts: [],
      activeShift: null,
    };
  }
  return db.stores[slug];
}

let previewBroadcastChannel: BroadcastChannel | null = null;
function getPreviewChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  if (!previewBroadcastChannel) {
    previewBroadcastChannel = new BroadcastChannel('bintigym_preview_sync');
  }
  return previewBroadcastChannel;
}

function emitAllInMemory(businessName: string, event?: SyncEventPayload, isRemote = false) {
  const cleanKey = normalizeStoreKey(businessName);
  activeSubscriptions.forEach((sub) => {
    if (normalizeStoreKey(sub.businessName) === cleanKey) {
      sub.refresh();
      if (event) sub.emit(event, isRemote);
    }
  });
}

// =====================================================================
// Supabase Row Mappers
// =====================================================================
function mapMemberRow(row: any): Member {
  const endDate = row.end_date ? String(row.end_date).split('T')[0] : '';
  return {
    id: row.id,
    memberId: row.member_code || row.memberId || '',
    name: row.name || '',
    phone: row.phone || '',
    phoneNormalized: row.phone_normalized || '',
    plan: row.plan || '',
    startDate: row.start_date ? String(row.start_date).split('T')[0] : '',
    endDate,
    status: getMemberStatus(endDate),
    registeredStore: row.registered_store_name || row.registeredStore || undefined,
  };
}

function mapAttendanceRow(row: any, storeName?: string): AttendanceRecord & { storeName?: string } {
  const ts = row.occurred_at || row.timestamp || row.created_at;
  const d = parseToDate(ts);
  return {
    id: row.id,
    timestamp: toIsoTimestampString(ts),
    time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
    memberId: row.member_code || row.memberId || '',
    name: row.name || 'Guest',
    phone: row.phone || '-',
    plan: row.plan || 'Standard',
    status: row.status || 'Active',
    storeName: storeName || row.storeName,
  };
}

function mapSaleRow(row: any) {
  const ts = row.occurred_at || row.timestamp || row.created_at;
  const d = parseToDate(ts);
  return {
    id: row.id,
    timestamp: toIsoTimestampString(ts),
    time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
    category: row.category || '',
    customer: row.customer || '',
    phone: row.phone || '',
    itemName: row.item_name,
    qty: row.qty,
    className: row.class_name,
    clientName: row.client_name,
    trainerName: row.trainer_name,
    sessions: row.sessions,
    paymentMethod: row.payment_method || 'Cash',
    payment: row.payment_method || 'Cash',
    amount: Number(row.amount) || 0,
    staff: row.staff_name || 'Duty Staff',
  };
}

function mapExpenseRow(row: any) {
  const ts = row.occurred_at || row.timestamp || row.created_at;
  const d = parseToDate(ts);
  return {
    id: row.id,
    timestamp: toIsoTimestampString(ts),
    time: getBruneiFormattedTime(isNaN(d.getTime()) ? undefined : d),
    category: row.category || '',
    description: row.description || '',
    trainerName: row.trainer_name,
    paymentMethod: row.payment_method || 'Cash',
    payment: row.payment_method || 'Cash',
    amount: Number(row.amount) || 0,
    staff: row.staff_name || 'Duty Staff',
  };
}

// =====================================================================
// Business Authentication & Branch Listing
// =====================================================================
export async function fetchStoresFromCloud(): Promise<string[]> {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const names = Object.values(db.stores).map((s) => s.name);
    return names.length > 0 ? names : ['Binti Gym'];
  }

  const supabase = getSupabaseClient();
  if (!supabase) return ['Binti Gym'];

  try {
    const { data, error } = await supabase.rpc('list_public_branches');
    if (!error && Array.isArray(data) && data.length > 0) {
      return data.map((r: any) => String(r.name)).filter(Boolean);
    }
  } catch (err) {
    console.warn('fetchStoresFromCloud notice:', err);
  }
  return ['Binti Gym'];
}

export async function authenticateCloudBusinessStore(
  name: string,
  pin: string,
  mode: 'login' | 'register'
): Promise<{ success: boolean; message?: string; businessName?: string }> {
  const cleanName = name.trim();
  const cleanPin = pin.trim();

  if (!cleanName || !cleanPin) {
    return { success: false, message: 'Store name and 4-digit PIN are required.' };
  }

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const slug = normalizeStoreKey(cleanName);
    const existing = db.stores[slug];
    const pinHash = await hashPreviewPin(cleanPin);

    if (mode === 'login') {
      if (!existing) {
        return {
          success: false,
          message: `Business "${cleanName}" not found. Switch to "Register New Store" to create it.`,
        };
      }
      if (existing.pinHash && existing.pinHash !== pinHash) {
        return {
          success: false,
          message: `Incorrect 4-digit PIN code for "${existing.name}".`,
        };
      }
      if (!existing.pinHash) {
        existing.pinHash = pinHash;
        savePreviewDb(db);
      }
      return { success: true, businessName: existing.name };
    }

    if (existing) {
      if (existing.pinHash && existing.pinHash === pinHash) {
        return { success: true, businessName: existing.name };
      }
      return {
        success: false,
        message: `Business "${existing.name}" is already registered. Switch to "Log In Store" and enter its registered PIN.`,
      };
    }

    db.stores[slug] = {
      slug,
      name: cleanName,
      pinHash,
      attendance: [],
      sales: [],
      expenses: [],
      staff: [{ id: 'STF-101', name: 'System Admin', phone: '', pin: '', registeredAt: new Date().toISOString() }],
      shifts: [],
      activeShift: null,
    };
    savePreviewDb(db);
    return { success: true, businessName: cleanName };
  }

  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/terminal-auth`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({ storeName: cleanName, pin: cleanPin, mode }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success || !data?.token) {
      return {
        success: false,
        message: data?.message || 'Could not verify store credentials.',
      };
    }

    setTerminalAuthSession({
      token: data.token,
      expiresAt: Number(data.expiresAt) || Date.now() + 12 * 60 * 60 * 1000,
      businessId: data.businessId,
      organizationId: data.organizationId,
      businessName: data.businessName || cleanName,
      storeSlug: data.storeSlug || normalizeStoreKey(cleanName),
    });

    // If freshly registered store in Supabase, optionally seed initial demo data if desired?
    // Keep newly registered stores clean (with 1 default admin staff entry) to avoid phantom revenue.
    return {
      success: true,
      businessName: data.businessName || cleanName,
    };
  } catch (err: any) {
    console.error('Supabase business authentication error:', err);
    return {
      success: false,
      message: 'Could not reach Supabase terminal authentication endpoint. Check your connection.',
    };
  }
}

export function logoutBusinessTerminal() {
  clearTerminalAuthSession();
  invalidateMembersCache();
}

export async function verifyKioskExitPin(
  pinInput: string,
  currentStoreName: string = 'Binti Gym'
): Promise<{ valid: boolean }> {
  const cleanInput = (pinInput || '').trim();
  if (!cleanInput) return { valid: false };

  const storeName = currentStoreName?.trim() || getStoredBusinessName() || 'Binti Gym';

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = db.stores[normalizeStoreKey(storeName)];
    if (!branch) return { valid: false };
    const inputHash = await hashPreviewPin(cleanInput);
    // If branch hasn't set a PIN yet in preview mode, accept the configured demo PIN once and bind it,
    // OR strictly compare against pinHash when set
    if (branch.pinHash) {
      return { valid: branch.pinHash === inputHash };
    }
    return { valid: cleanInput.length >= 4 };
  }

  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/terminal-auth`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      },
      body: JSON.stringify({
        storeName,
        pin: cleanInput,
        mode: 'verify_kiosk_exit',
      }),
    });
    const data = await res.json().catch(() => ({}));
    return { valid: Boolean(res.ok && data?.success) };
  } catch (err) {
    console.warn('verifyKioskExitPin error:', err);
    return { valid: false };
  }
}

// =====================================================================
// Real-Time Subscription (Free-Tier Optimized: Scoped, Coalesced & Resilient)
// =====================================================================
const activeRealtimeChannels = new Map<string, any>();
const channelLifecycleQueues = new Map<string, Promise<void>>();

function enqueueChannelTask(channelKey: string, task: () => Promise<void>): Promise<void> {
  const prev = channelLifecycleQueues.get(channelKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  channelLifecycleQueues.set(channelKey, next);
  return next;
}

export function triggerLiveSyncRefresh(businessName?: string): void {
  const targetKey = businessName ? normalizeStoreKey(businessName) : null;
  activeSubscriptions.forEach((sub) => {
    if (!targetKey || normalizeStoreKey(sub.businessName) === targetKey) {
      sub.refresh();
    }
  });
}

export function subscribeSupabaseBusiness(
  businessName: string,
  onDataUpdate: (data: DashboardData, event?: SyncEventPayload, isRemote?: boolean) => void,
  onStatusChange?: (status: 'connected' | 'reconnecting' | 'offline') => void,
  viewDate?: string,
  mode: 'dashboard' | 'kiosk' = 'dashboard'
) {
  let isUnsubscribed = false;
  const cleanName = (businessName || getStoredBusinessName()).trim();
  const sessionAtInit = getTerminalAuthSession();
  const channelName = resolveRealtimeChannelName(cleanName, sessionAtInit?.storeSlug);
  const cleanSlug = channelName.replace(/^branch:/, '');
  const myDeviceId = getDeviceId();
  const activeDate = viewDate || getBruneiTodayIsoDate();

  let liveMembers: Member[] = [];
  let liveAttendance: any[] = [];
  let liveSales: any[] = [];
  let liveExpenses: any[] = [];
  let liveStaff: RegisteredStaff[] = [];
  let liveActiveShift: StaffShift | null = getStoredActiveShift(cleanName);
  let liveAvailableStores: string[] = [cleanName];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  let realtimeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let realtimeRetryAttempt = 0;
  let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let reloadInFlight: Promise<void> | null = null;
  let pendingReload = false;

  let realtimeSubscribed = !isSupabaseConfigured();
  let lastFetchOk = false;

  const notifyStatus = () => {
    if (isUnsubscribed) return;
    const isOnline = typeof navigator !== 'undefined' ? navigator.onLine : true;
    const hasSession = Boolean(getTerminalAuthSession());
    onStatusChange?.(
      computeSyncHealthStatus({
        isOnline,
        isSupabaseConfigured: isSupabaseConfigured(),
        hasSession,
        realtimeSubscribed,
        lastFetchOk,
      })
    );
  };

  const emitDashboard = (eventPayload?: SyncEventPayload, isRemote = false) => {
    if (isUnsubscribed) return;
    const dashboard = computeDashboardFromCollections(
      activeDate,
      liveMembers,
      liveAttendance,
      liveSales,
      liveExpenses,
      liveStaff,
      liveActiveShift,
      '',
      liveAvailableStores
    );
    onDataUpdate(dashboard, eventPayload, isRemote);
  };

  // Helper to load scoped data for the current date window
  const performLoadScopedWindow = async () => {
    if (isUnsubscribed) return;

    if (!isSupabaseConfigured()) {
      const db = loadPreviewDb();
      const branch = ensurePreviewBranch(db, cleanName);
      liveMembers = db.members;
      liveAttendance = branch.attendance.map((a) => ({ ...a, storeName: branch.name }));
      liveSales = branch.sales;
      liveExpenses = branch.expenses;
      liveStaff = branch.staff;
      liveActiveShift = branch.activeShift;
      liveAvailableStores = Object.values(db.stores).map((s) => s.name);
      saveStoredActiveShift(liveActiveShift, cleanName);
      lastFetchOk = true;
      realtimeSubscribed = true;
      notifyStatus();
      emitDashboard();
      return;
    }

    const supabase = getSupabaseClient();
    const session = getTerminalAuthSession();

    if (!supabase || !session) {
      // Waiting for terminal PIN login — emit safe empty shell without querying locked RLS tables
      lastFetchOk = true;
      notifyStatus();
      emitDashboard();
      return;
    }

    // In Kiosk mode, skip dashboard financial queries entirely (zero unnecessary egress!)
    if (mode === 'kiosk') {
      lastFetchOk = true;
      notifyStatus();
      emitDashboard();
      return;
    }

    try {
      const { minIso, maxIso } = buildBruneiDateWindowBounds(activeDate, 1);
      const next7Days = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

      const [attRes, salesRes, expRes, shiftRes, staffRes, expMembersRes, storesList] = await Promise.all([
        supabase
          .from('attendance')
          .select('id, occurred_at, member_code, name, phone, plan, status')
          .eq('business_id', session.businessId)
          .gte('occurred_at', minIso)
          .lte('occurred_at', maxIso)
          .order('occurred_at', { ascending: false })
          .limit(500),
        supabase
          .from('sales')
          .select('id, occurred_at, category, customer, phone, item_name, qty, class_name, client_name, trainer_name, sessions, payment_method, amount, staff_name')
          .eq('business_id', session.businessId)
          .gte('occurred_at', minIso)
          .lte('occurred_at', maxIso)
          .order('occurred_at', { ascending: false })
          .limit(500),
        supabase
          .from('expenses')
          .select('id, occurred_at, category, description, trainer_name, payment_method, amount, staff_name')
          .eq('business_id', session.businessId)
          .gte('occurred_at', minIso)
          .lte('occurred_at', maxIso)
          .order('occurred_at', { ascending: false })
          .limit(500),
        supabase
          .from('shifts')
          .select('id, shift_code, staff_name, shift_title, start_time, start_timestamp, starting_float, notes')
          .eq('business_id', session.businessId)
          .eq('status', 'active')
          .order('start_timestamp', { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase
          .from('staff')
          .select('id, staff_code, name, phone, registered_at')
          .eq('business_id', session.businessId)
          .eq('is_active', true)
          .limit(50),
        // Load only expiring/expired members for the KPI alert counter instead of scanning all members!
        supabase
          .from('members')
          .select('id, member_code, name, phone, phone_normalized, plan, start_date, end_date, registered_store_name')
          .eq('organization_id', session.organizationId)
          .lte('end_date', next7Days)
          .order('end_date', { ascending: true })
          .limit(100),
        fetchStoresFromCloud(),
      ]);

      if (isUnsubscribed) return;

      const firstErr = attRes.error || salesRes.error || expRes.error || shiftRes.error || staffRes.error;
      if (firstErr) {
        throw firstErr;
      }

      liveAttendance = (attRes.data || []).map((r) => mapAttendanceRow(r, cleanName));
      liveSales = (salesRes.data || []).map(mapSaleRow);
      liveExpenses = (expRes.data || []).map(mapExpenseRow);
      liveStaff = (staffRes.data || []).map((s: any) => ({
        id: s.staff_code || s.id,
        name: s.name,
        phone: s.phone || '',
        pin: '',
        registeredAt: s.registered_at || '',
      }));

      if (shiftRes.data) {
        liveActiveShift = {
          id: shiftRes.data.shift_code || shiftRes.data.id,
          staffName: shiftRes.data.staff_name,
          shiftTitle: shiftRes.data.shift_title,
          startTime: shiftRes.data.start_time,
          startTimestamp: Number(shiftRes.data.start_timestamp),
          startingFloat: Number(shiftRes.data.starting_float) || 0,
          notes: shiftRes.data.notes || '',
        };
      } else {
        liveActiveShift = null;
      }
      saveStoredActiveShift(liveActiveShift, cleanName);

      // Merge any cached members with expiring members for KPI counts
      const expMembers = (expMembersRes.data || []).map(mapMemberRow);
      if (cachedMembersList && cachedMembersList.length > 0) {
        liveMembers = cachedMembersList;
      } else {
        liveMembers = expMembers;
      }

      if (storesList.length > 0) {
        liveAvailableStores = storesList;
      }

      retryAttempt = 0;
      lastFetchOk = true;
      notifyStatus();
      emitDashboard();
    } catch (err) {
      console.warn('Supabase dashboard load error:', err);
      lastFetchOk = false;
      notifyStatus();
      if (!isUnsubscribed && retryAttempt < 3) {
        const delay = 1500 * Math.pow(2, retryAttempt++);
        retryTimer = setTimeout(() => scheduleReload(true), delay);
      }
    }
  };

  const runLoadScopedWindow = (): Promise<void> => {
    if (isUnsubscribed) return Promise.resolve();
    if (reloadInFlight) {
      pendingReload = true;
      return reloadInFlight;
    }
    reloadInFlight = (async () => {
      try {
        await performLoadScopedWindow();
      } finally {
        reloadInFlight = null;
        if (pendingReload && !isUnsubscribed) {
          pendingReload = false;
          void runLoadScopedWindow();
        }
      }
    })();
    return reloadInFlight;
  };

  const scheduleReload = (immediate = false) => {
    if (isUnsubscribed) return;
    if (immediate) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      void runLoadScopedWindow();
      return;
    }
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runLoadScopedWindow();
    }, 120);
  };

  let bcListener: ((ev: MessageEvent) => void) | null = null;
  let realtimeChannel: any = null;

  const stopFallbackPolling = () => {
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer);
      fallbackPollTimer = null;
    }
  };

  const startFallbackPolling = () => {
    if (fallbackPollTimer || isUnsubscribed || mode === 'kiosk' || !isSupabaseConfigured()) return;
    fallbackPollTimer = setInterval(() => {
      if (isUnsubscribed || realtimeSubscribed) {
        stopFallbackPolling();
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      scheduleReload(true);
    }, 10_000);
  };

  const cleanupChannelTopic = async (supabase: ReturnType<typeof getSupabaseClient>, topicName: string) => {
    if (!supabase) return;
    const prevChannel = activeRealtimeChannels.get(topicName);
    if (prevChannel) {
      activeRealtimeChannels.delete(topicName);
      await supabase.removeChannel(prevChannel).catch(() => {});
    }
    const realtimeTopic = `realtime:${topicName}`;
    const stale = supabase
      .getChannels()
      .filter((c: any) => c.topic === realtimeTopic);
    for (const ch of stale) {
      await supabase.removeChannel(ch).catch(() => {});
    }
  };

  const connectRealtime = () => {
    if (isUnsubscribed || !isSupabaseConfigured()) return;
    return enqueueChannelTask(channelName, async () => {
      if (isUnsubscribed) return;
      const supabase = getSupabaseClient();
      const session = getTerminalAuthSession();
      if (!supabase || !session) return;

      try {
        await supabase.realtime.setAuth(session.token);
      } catch {}

      await cleanupChannelTopic(supabase, channelName);
      if (isUnsubscribed) return;

      const ch = supabase.channel(channelName, {
        config: {
          broadcast: { self: false, ack: false },
        },
      });
      realtimeChannel = ch;
      activeRealtimeChannels.set(channelName, ch);

      ch.on('broadcast', { event: 'sync_event' }, ({ payload }: { payload: SyncEventPayload }) => {
        if (isUnsubscribed || realtimeChannel !== ch || !payload) return;
        const isRemote = Boolean(payload.deviceId && payload.deviceId !== myDeviceId);
        if (payload.type === 'membership') {
          invalidateMembersCache();
        }
        scheduleReload(true);
        emitDashboard(payload, isRemote);
      });

      if (mode === 'dashboard') {
        ch.on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'attendance', filter: `business_id=eq.${session.businessId}` },
          () => {
            if (!isUnsubscribed && realtimeChannel === ch) scheduleReload(false);
          }
        )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'sales', filter: `business_id=eq.${session.businessId}` },
            () => {
              if (!isUnsubscribed && realtimeChannel === ch) scheduleReload(false);
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'expenses', filter: `business_id=eq.${session.businessId}` },
            () => {
              if (!isUnsubscribed && realtimeChannel === ch) scheduleReload(false);
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'shifts', filter: `business_id=eq.${session.businessId}` },
            () => {
              if (!isUnsubscribed && realtimeChannel === ch) scheduleReload(false);
            }
          )
          .on(
            'postgres_changes',
            { event: '*', schema: 'public', table: 'members', filter: `organization_id=eq.${session.organizationId}` },
            () => {
              if (!isUnsubscribed && realtimeChannel === ch) {
                invalidateMembersCache();
                scheduleReload(false);
              }
            }
          );
      }

      ch.subscribe((status: string, err?: any) => {
        if (isUnsubscribed || realtimeChannel !== ch) return;
        if (status === 'SUBSCRIBED') {
          realtimeSubscribed = true;
          realtimeRetryAttempt = 0;
          stopFallbackPolling();
          notifyStatus();
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          if (err) {
            console.warn('Supabase Realtime channel warning:', status, err);
          }
          realtimeSubscribed = false;
          notifyStatus();
          startFallbackPolling();
          if (!realtimeRetryTimer && !isUnsubscribed) {
            const delay = Math.min(30_000, 2000 * Math.pow(2, realtimeRetryAttempt++));
            realtimeRetryTimer = setTimeout(() => {
              realtimeRetryTimer = null;
              void connectRealtime();
            }, delay);
          }
        }
      });
    });
  };

  const handleOnline = () => {
    notifyStatus();
    scheduleReload(true);
    if (isSupabaseConfigured() && getTerminalAuthSession() && !realtimeSubscribed && !realtimeRetryTimer) {
      void connectRealtime();
    }
  };
  const handleOffline = () => {
    realtimeSubscribed = false;
    notifyStatus();
  };
  const handleVisibilityOrFocus = () => {
    if (isUnsubscribed) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    scheduleReload(true);
    if (isSupabaseConfigured() && getTerminalAuthSession() && !realtimeSubscribed && !realtimeRetryTimer) {
      void connectRealtime();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('focus', handleVisibilityOrFocus);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
  }

  // Initial load
  scheduleReload(true);

  if (!isSupabaseConfigured()) {
    const bc = getPreviewChannel();
    if (bc) {
      bcListener = (ev: MessageEvent) => {
        const payload = ev.data as { storeSlug?: string; event?: SyncEventPayload };
        if (payload?.storeSlug === cleanSlug && payload?.event) {
          const isRemote = Boolean(payload.event.deviceId && payload.event.deviceId !== myDeviceId);
          if (payload.event.type === 'membership') {
            invalidateMembersCache();
          }
          scheduleReload(true);
          if (isRemote) {
            emitDashboard(payload.event, true);
          }
        }
      };
      bc.addEventListener('message', bcListener);
    }
  } else {
    void connectRealtime();
  }

  const subscriptionObj: ActiveSubscription = {
    businessName: cleanName,
    refresh: () => {
      scheduleReload(true);
    },
    updateMembers: (updater) => {
      liveMembers = updater(liveMembers);
    },
    emit: (evt, isRemote = false) => emitDashboard(evt, isRemote),
  };
  activeSubscriptions.add(subscriptionObj);

  return () => {
    isUnsubscribed = true;
    activeSubscriptions.delete(subscriptionObj);
    if (retryTimer) clearTimeout(retryTimer);
    if (realtimeRetryTimer) clearTimeout(realtimeRetryTimer);
    if (debounceTimer) clearTimeout(debounceTimer);
    stopFallbackPolling();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    }
    if (bcListener) {
      getPreviewChannel()?.removeEventListener('message', bcListener);
    }
    if (isSupabaseConfigured()) {
      const channelToRemove = realtimeChannel;
      realtimeChannel = null;
      void enqueueChannelTask(channelName, async () => {
        const supabase = getSupabaseClient();
        if (!supabase) return;
        if (channelToRemove) {
          if (activeRealtimeChannels.get(channelName) === channelToRemove) {
            activeRealtimeChannels.delete(channelName);
          }
          await supabase.removeChannel(channelToRemove).catch(() => {});
        }
      });
    }
  };
}

// =====================================================================
// Realtime Event Broadcast
// =====================================================================
export async function dbBroadcastEvent(businessName: string, event: SyncEventPayload) {
  const myDeviceId = getDeviceId();
  const payload: SyncEventPayload = {
    ...event,
    deviceId: myDeviceId,
    timestampMs: Date.now(),
  };

  if (!isSupabaseConfigured()) {
    try {
      getPreviewChannel()?.postMessage({
        storeSlug: normalizeStoreKey(businessName),
        event: payload,
      });
    } catch {}
    return;
  }

  const session = getTerminalAuthSession();
  const channelKey = resolveRealtimeChannelName(businessName, session?.storeSlug);
  const channel = activeRealtimeChannels.get(channelKey);
  if (channel) {
    try {
      const status = await channel.send({
        type: 'broadcast',
        event: 'sync_event',
        payload,
      });
      if (status === 'ok') return;
    } catch {}
  }

  // Fallback: send via temporary channel REST API if subscription channel wasn't ready yet
  const supabase = getSupabaseClient();
  if (supabase && session) {
    try {
      await supabase.realtime.setAuth(session.token);
      const tempChannel = supabase.channel(channelKey);
      await tempChannel.httpSend('sync_event', payload);
      await supabase.removeChannel(tempChannel).catch(() => {});
    } catch {}
  }
}

// =====================================================================
// Require Authenticated Session Helper for Supabase Mode
// =====================================================================
function requireSupabaseContext() {
  const supabase = getSupabaseClient();
  const session = getTerminalAuthSession();
  if (!supabase || !session) {
    throw new Error('Terminal session locked or unauthenticated. Please log in with your store PIN.');
  }
  return { supabase, session };
}

// =====================================================================
// Check-In Operations (1 Round-Trip RPC in Supabase)
// =====================================================================
export async function dbCheckInPhone(businessName: string, phone: string): Promise<CheckInResponse> {
  const cleanPhone = phone.trim();
  if (!cleanPhone) {
    return { success: false, message: 'Please enter your registered phone number.' };
  }

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const norm = normalizePhoneNumber(cleanPhone);

    const matched = db.members.filter(
      (m) =>
        matchesFullPhoneNumber(m.phone, cleanPhone) ||
        (m.phoneNormalized && m.phoneNormalized === norm) ||
        m.memberId.trim().toLowerCase() === cleanPhone.toLowerCase()
    );

    if (matched.length === 0) {
      return {
        success: false,
        notFound: true,
        message: `No registered member found with phone: "${cleanPhone}". Please enter the exact phone number registered on your account.`,
      };
    }

    if (matched.length > 1) {
      return {
        success: true,
        multiple: true,
        members: matched.map((m) => ({
          memberId: m.memberId,
          fullName: m.name,
          phone: m.phone,
          plan: m.plan,
          planType: m.plan,
          status: getMemberStatus(m.endDate),
          expirationDate: m.endDate,
        })),
      };
    }

    const member = matched[0];
    const memberStatus = getMemberStatus(member.endDate);
    if (memberStatus === 'Expired') {
      const evt: SyncEventPayload = {
        type: 'expired',
        title: '🚫 Expired Member Check-In Blocked',
        message: `Check-in blocked: ${member.name} (ID #${member.memberId}) is EXPIRED!`,
        timestamp: getBruneiFormattedTime(new Date(), true),
        memberName: member.name,
        memberId: member.memberId,
      };
      dbBroadcastEvent(businessName, evt);
      return {
        success: false,
        isExpired: true,
        message: `Check-in blocked: Membership for ${member.name} is EXPIRED (ended on ${member.endDate || 'N/A'}). Current status is Expired. Please renew membership at the front desk.`,
        members: [
          {
            memberId: member.memberId,
            fullName: member.name,
            phone: member.phone,
            plan: member.plan,
            planType: member.plan,
            status: 'Expired',
            expirationDate: member.endDate,
          },
        ],
      };
    }

    const now = new Date();
    branch.attendance.unshift({
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: makeBruneiTimestamp(undefined, now),
      memberId: member.memberId,
      name: member.name,
      phone: member.phone,
      plan: member.plan,
      status: memberStatus,
      storeName: branch.name,
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
    dbBroadcastEvent(businessName, {
      type: 'checkin',
      title: '🔔 Member Check-In',
      message: `Welcome back, ${member.name}! Checked in via phone (${cleanPhone}) at ${businessName}`,
      timestamp: getBruneiFormattedTime(now, true),
      memberName: member.name,
      memberId: member.memberId,
    });

    return {
      success: true,
      message: `Welcome back, ${member.name}!`,
      members: [
        {
          memberId: member.memberId,
          fullName: member.name,
          phone: member.phone,
          plan: member.plan,
          planType: member.plan,
          status: memberStatus,
          expirationDate: member.endDate,
        },
      ],
    };
  }

  const { supabase, session } = requireSupabaseContext();
  const res = await withBoundedRetry(async () => {
    const { data, error } = await supabase.rpc('checkin_member_atomic', {
      p_business_id: session.businessId,
      p_lookup: cleanPhone,
      p_mode: 'phone',
      p_device_id: getDeviceId(),
    });
    if (error) throw error;
    return data as CheckInResponse;
  });

  if (res.isExpired && res.members?.[0]) {
    const m = res.members[0];
    await dbBroadcastEvent(businessName, {
      type: 'expired',
      title: '🚫 Expired Member Check-In Blocked',
      message: `Check-in blocked: ${m.fullName} (ID #${m.memberId}) is EXPIRED!`,
      timestamp: getBruneiFormattedTime(new Date(), true),
      memberName: m.fullName,
      memberId: m.memberId,
    });
  } else if (res.success && !res.multiple && res.members?.[0]) {
    const m = res.members[0];
    emitAllInMemory(businessName);
    await dbBroadcastEvent(businessName, {
      type: 'checkin',
      title: '🔔 Member Check-In',
      message: `Welcome back, ${m.fullName}! Checked in via phone (${cleanPhone}) at ${businessName}`,
      timestamp: getBruneiFormattedTime(new Date(), true),
      memberName: m.fullName,
      memberId: m.memberId,
    });
  }
  return res;
}

export async function dbCheckInId(businessName: string, memberId: string): Promise<CheckInResponse> {
  const cleanId = memberId.trim();
  if (!cleanId) {
    return { success: false, notFound: true, message: 'Please enter a valid Member ID.' };
  }

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const norm = normalizePhoneNumber(cleanId);
    const matched = db.members.find(
      (m) =>
        m.memberId.trim().toLowerCase() === cleanId.toLowerCase() ||
        (norm && m.phoneNormalized === norm)
    );

    if (!matched) {
      return { success: false, notFound: true, message: `Member ID #${cleanId} not found.` };
    }

    const memberStatus = getMemberStatus(matched.endDate);
    if (memberStatus === 'Expired') {
      dbBroadcastEvent(businessName, {
        type: 'expired',
        title: '🚫 Expired Member Check-In Blocked',
        message: `Check-in blocked: Member #${matched.memberId} (${matched.name}) is EXPIRED!`,
        timestamp: getBruneiFormattedTime(new Date(), true),
        memberName: matched.name,
        memberId: matched.memberId,
      });
      return {
        success: false,
        isExpired: true,
        message: `Check-in blocked: Membership for ${matched.name} is EXPIRED (ended on ${matched.endDate || 'N/A'}). Current status is Expired. Please renew membership at the front desk.`,
        members: [
          {
            memberId: matched.memberId,
            fullName: matched.name,
            phone: matched.phone,
            plan: matched.plan,
            planType: matched.plan,
            status: 'Expired',
            expirationDate: matched.endDate,
          },
        ],
      };
    }

    const now = new Date();
    branch.attendance.unshift({
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: makeBruneiTimestamp(undefined, now),
      memberId: matched.memberId,
      name: matched.name,
      phone: matched.phone,
      plan: matched.plan,
      status: memberStatus,
      storeName: branch.name,
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
    dbBroadcastEvent(businessName, {
      type: 'checkin',
      title: '🔔 Member Check-In',
      message: `Welcome back, ${matched.name}! (ID #${matched.memberId}) at ${businessName}`,
      timestamp: getBruneiFormattedTime(now, true),
      memberName: matched.name,
      memberId: matched.memberId,
    });

    return {
      success: true,
      message: `Welcome back, ${matched.name}!`,
      members: [
        {
          memberId: matched.memberId,
          fullName: matched.name,
          phone: matched.phone,
          plan: matched.plan,
          planType: matched.plan,
          status: memberStatus,
          expirationDate: matched.endDate,
        },
      ],
    };
  }

  const { supabase, session } = requireSupabaseContext();
  const res = await withBoundedRetry(async () => {
    const { data, error } = await supabase.rpc('checkin_member_atomic', {
      p_business_id: session.businessId,
      p_lookup: cleanId,
      p_mode: 'id',
      p_device_id: getDeviceId(),
    });
    if (error) throw error;
    return data as CheckInResponse;
  });

  if (res.isExpired && res.members?.[0]) {
    const m = res.members[0];
    await dbBroadcastEvent(businessName, {
      type: 'expired',
      title: '🚫 Expired Member Check-In Blocked',
      message: `Check-in blocked: Member #${m.memberId} (${m.fullName}) is EXPIRED!`,
      timestamp: getBruneiFormattedTime(new Date(), true),
      memberName: m.fullName,
      memberId: m.memberId,
    });
  } else if (res.success && res.members?.[0]) {
    const m = res.members[0];
    emitAllInMemory(businessName);
    await dbBroadcastEvent(businessName, {
      type: 'checkin',
      title: '🔔 Member Check-In',
      message: `Welcome back, ${m.fullName}! (ID #${m.memberId}) at ${businessName}`,
      timestamp: getBruneiFormattedTime(new Date(), true),
      memberName: m.fullName,
      memberId: m.memberId,
    });
  }
  return res;
}

// =====================================================================
// POS, Walk-In, Class, PT, Expenses Mutations
// =====================================================================
export async function dbRecordWalkIn(
  businessName: string,
  data: { name: string; phone?: string; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);
  const parsedAmount = Number(data.amount) || 0;
  const payMethod = data.paymentMethod || 'Cash';

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const idSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    branch.attendance.unshift({
      id: `att-${idSuffix}`,
      timestamp,
      memberId: 'GUEST',
      name: data.name || 'Walk-In Guest',
      phone: data.phone || '-',
      plan: 'Walk-In Pass',
      status: 'Active',
      storeName: branch.name,
    });
    branch.sales.unshift({
      id: `sale-${idSuffix}`,
      timestamp,
      category: 'Walk-In',
      customer: `${data.name || 'Walk-In Guest'} (Walk-In)`,
      phone: data.phone || '-',
      paymentMethod: payMethod,
      amount: parsedAmount,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('record_walkin_atomic', {
        p_business_id: session.businessId,
        p_name: data.name || 'Walk-In Guest',
        p_phone: data.phone || '-',
        p_amount: parsedAmount,
        p_payment_method: payMethod,
        p_staff_name: data.staff || 'Duty Staff',
        p_occurred_at: timestamp,
        p_device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'walkin',
    title: '🎟️ Walk-In Pass Issued',
    message: `Guest ${data.name || 'Walk-In'}${data.phone ? ` (${data.phone})` : ''} checked in ($${parsedAmount.toFixed(2)} via ${payMethod})`,
    timestamp: getBruneiFormattedTime(now, true),
    memberName: data.name,
    paymentMethod: payMethod,
    amount: parsedAmount,
  });
}

export async function dbRecordPOS(
  businessName: string,
  data: { itemName: string; qty: number; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.sales.unshift({
      id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'POS',
      customer: `${data.itemName} x${data.qty}`,
      itemName: data.itemName,
      qty: Number(data.qty) || 1,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.amount) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('sales').insert({
        business_id: session.businessId,
        occurred_at: timestamp,
        category: 'POS',
        customer: `${data.itemName} x${data.qty}`,
        item_name: data.itemName,
        qty: Math.max(1, Number(data.qty) || 1),
        payment_method: data.paymentMethod || 'Cash',
        amount: Math.max(0, Number(data.amount) || 0),
        staff_name: data.staff || 'Duty Staff',
        device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'pos',
    title: '🛒 POS Item Sold',
    message: `Sold ${data.itemName} (x${data.qty}) - $${data.amount}`,
    timestamp: getBruneiFormattedTime(now, true),
  });
}

export async function dbRecordClass(
  businessName: string,
  data: { className: string; clientName: string; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.sales.unshift({
      id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'Class',
      customer: `${data.clientName} (${data.className})`,
      className: data.className,
      clientName: data.clientName,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.amount) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('sales').insert({
        business_id: session.businessId,
        occurred_at: timestamp,
        category: 'Class',
        customer: `${data.clientName} (${data.className})`,
        class_name: data.className,
        client_name: data.clientName,
        payment_method: data.paymentMethod || 'Cash',
        amount: Math.max(0, Number(data.amount) || 0),
        staff_name: data.staff || 'Duty Staff',
        device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'class',
    title: '🧘 Class Pass Sold',
    message: `Class pass for ${data.className} recorded for ${data.clientName}`,
    timestamp: getBruneiFormattedTime(now, true),
  });
}

export async function dbRecordPTIn(
  businessName: string,
  data: { trainerName: string; clientName: string; sessions: string; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.sales.unshift({
      id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'Personal Training',
      customer: `Client: ${data.clientName} | Trainer: ${data.trainerName} | ${data.sessions} Sessions`,
      trainerName: data.trainerName,
      clientName: data.clientName,
      sessions: data.sessions,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.amount) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('sales').insert({
        business_id: session.businessId,
        occurred_at: timestamp,
        category: 'Personal Training',
        customer: `Client: ${data.clientName} | Trainer: ${data.trainerName} | ${data.sessions} Sessions`,
        trainer_name: data.trainerName,
        client_name: data.clientName,
        sessions: data.sessions,
        payment_method: data.paymentMethod || 'Cash',
        amount: Math.max(0, Number(data.amount) || 0),
        staff_name: data.staff || 'Duty Staff',
        device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'pt',
    title: '💪 Personal Training Package',
    message: `PT Package: ${data.clientName} with Coach ${data.trainerName}`,
    timestamp: getBruneiFormattedTime(now, true),
  });
}

export async function dbRecordPTOut(
  businessName: string,
  data: { trainerName: string; description: string; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.expenses.unshift({
      id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'PT Payout',
      description: `Coach ${data.trainerName} - ${data.description || 'PT Session Payout'}`,
      trainerName: data.trainerName,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.amount) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('expenses').insert({
        business_id: session.businessId,
        occurred_at: timestamp,
        category: 'PT Payout',
        description: `Coach ${data.trainerName} - ${data.description || 'PT Session Payout'}`,
        trainer_name: data.trainerName,
        payment_method: data.paymentMethod || 'Cash',
        amount: Math.max(0, Number(data.amount) || 0),
        staff_name: data.staff || 'Duty Staff',
        device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'pt',
    title: '💸 PT Payout Recorded',
    message: `PT payout for Coach ${data.trainerName}: $${data.amount}`,
    timestamp: getBruneiFormattedTime(now, true),
  });
}

export async function dbRecordExpense(
  businessName: string,
  data: { category: string; description: string; amount: number; paymentMethod: string; staff?: string; viewDate?: string }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.expenses.unshift({
      id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: data.category,
      description: data.description,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.amount) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('expenses').insert({
        business_id: session.businessId,
        occurred_at: timestamp,
        category: data.category,
        description: data.description,
        payment_method: data.paymentMethod || 'Cash',
        amount: Math.max(0, Number(data.amount) || 0),
        staff_name: data.staff || 'Duty Staff',
        device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'expense',
    title: '🧾 Expense Logged',
    message: `Expense logged: ${data.description || data.category} ($${data.amount})`,
    timestamp: getBruneiFormattedTime(now, true),
  });
}

// =====================================================================
// Member Registration, Renewal, Update, Delete & Paginated Directory
// =====================================================================
export async function dbRegisterMember(
  businessName: string,
  data: {
    memberId?: string;
    name: string;
    phone: string;
    planType: string;
    price: number;
    startDate: string;
    endDate: string;
    paymentMethod: string;
    staff?: string;
    viewDate?: string;
  }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);
  const memberId = (data.memberId || '').trim() || generateMemberCode();
  const normPhone = normalizePhoneNumber(data.phone);
  const status = getMemberStatus(data.endDate);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const newMember: Member = {
      memberId,
      name: data.name,
      phone: data.phone,
      phoneNormalized: normPhone,
      plan: data.planType,
      startDate: data.startDate,
      endDate: data.endDate,
      status,
      registeredStore: businessName,
    };
    const existingIdx = db.members.findIndex((m) => m.memberId.toLowerCase() === memberId.toLowerCase());
    if (existingIdx >= 0) db.members[existingIdx] = newMember;
    else db.members.unshift(newMember);

    branch.sales.unshift({
      id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'Membership',
      customer: `${data.name} (${data.planType})`,
      phone: data.phone,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.price) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('register_member_atomic', {
        p_business_id: session.businessId,
        p_member_code: memberId,
        p_name: data.name,
        p_phone: data.phone,
        p_plan_type: data.planType,
        p_price: Math.max(0, Number(data.price) || 0),
        p_start_date: data.startDate || getBruneiTodayIsoDate(),
        p_end_date: data.endDate || null,
        p_payment_method: data.paymentMethod || 'Cash',
        p_staff_name: data.staff || 'Duty Staff',
        p_occurred_at: timestamp,
        p_device_id: getDeviceId(),
      });
      if (error) throw error;
    });
  }

  invalidateMembersCache();
  emitAllInMemory(businessName);

  dbBroadcastEvent(businessName, {
    type: 'membership',
    title: '⭐ New Member Registered',
    message: `Registered new member ${data.name} (${data.planType}) at ${businessName}`,
    timestamp: getBruneiFormattedTime(now, true),
    memberName: data.name,
    memberId,
  });
}

export async function dbRenewMember(
  businessName: string,
  data: {
    memberId: string;
    planType: string;
    price: number;
    paymentMethod: string;
    staff?: string;
    viewDate?: string;
    newEndDate?: string;
  }
) {
  const now = new Date();
  const timestamp = makeBruneiTimestamp(data.viewDate, now);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const idx = db.members.findIndex((m) => m.memberId.toLowerCase() === data.memberId.trim().toLowerCase());
    if (idx < 0) throw new Error(`Member ${data.memberId} not found.`);
    const newEndDate = data.newEndDate || calculateRenewalEndDate(db.members[idx].endDate, data.planType);
    db.members[idx] = {
      ...db.members[idx],
      plan: data.planType,
      endDate: newEndDate,
      status: getMemberStatus(newEndDate),
    };
    branch.sales.unshift({
      id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      category: 'Membership',
      customer: `Renewal: Member #${data.memberId} (${data.planType})`,
      phone: db.members[idx].phone,
      paymentMethod: data.paymentMethod || 'Cash',
      amount: Number(data.price) || 0,
      staff: data.staff || 'Duty Staff',
    });
    savePreviewDb(db);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('renew_member_atomic', {
        p_business_id: session.businessId,
        p_member_code: data.memberId,
        p_plan_type: data.planType,
        p_price: Math.max(0, Number(data.price) || 0),
        p_new_end_date: data.newEndDate || null,
        p_payment_method: data.paymentMethod || 'Cash',
        p_staff_name: data.staff || 'Duty Staff',
        p_occurred_at: timestamp,
        p_device_id: getDeviceId(),
      });
      if (error) throw error;
    });
  }

  invalidateMembersCache();
  emitAllInMemory(businessName);

  dbBroadcastEvent(businessName, {
    type: 'membership',
    title: '🔄 Membership Renewed',
    message: `Renewed membership for #${data.memberId} (${data.planType}) at ${businessName}`,
    timestamp: getBruneiFormattedTime(now, true),
    memberId: data.memberId,
  });
}

export async function dbUpdateMember(
  businessName: string,
  memberId: string,
  updates: {
    name?: string;
    phone?: string;
    plan?: string;
    startDate?: string;
    endDate?: string;
    status?: 'active' | 'expiring' | 'expired' | 'Active' | 'Expiring Soon' | 'Expired';
  }
) {
  const cleanId = (memberId || '').trim();
  const normPhone = updates.phone !== undefined ? normalizePhoneNumber(updates.phone) : undefined;

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const idx = db.members.findIndex((m) => m.memberId.toLowerCase() === cleanId.toLowerCase());
    if (idx >= 0) {
      const nextEnd = updates.endDate !== undefined ? updates.endDate : db.members[idx].endDate;
      db.members[idx] = {
        ...db.members[idx],
        name: updates.name ?? db.members[idx].name,
        phone: updates.phone ?? db.members[idx].phone,
        phoneNormalized: normPhone ?? db.members[idx].phoneNormalized,
        plan: updates.plan ?? db.members[idx].plan,
        startDate: updates.startDate ?? db.members[idx].startDate,
        endDate: nextEnd,
        status: getMemberStatus(nextEnd),
      };
      savePreviewDb(db);
    }
  } else {
    const { supabase, session } = requireSupabaseContext();
    const payload: Record<string, any> = { device_id: getDeviceId() };
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.phone !== undefined) {
      payload.phone = updates.phone.trim();
      payload.phone_normalized = normPhone;
    }
    if (updates.plan !== undefined) payload.plan = updates.plan;
    if (updates.startDate !== undefined) payload.start_date = updates.startDate;
    if (updates.endDate !== undefined) payload.end_date = updates.endDate;

    await withBoundedRetry(async () => {
      const { error } = await supabase
        .from('members')
        .update(payload)
        .eq('organization_id', session.organizationId)
        .eq('member_code', cleanId);
      if (error) throw error;
    });
  }

  invalidateMembersCache();
  emitAllInMemory(businessName);

  dbBroadcastEvent(businessName, {
    type: 'membership',
    title: '✏️ Member Updated',
    message: `Updated profile for member ${updates.name || cleanId} across all store terminals.`,
    timestamp: getBruneiFormattedTime(new Date(), true),
    memberId: cleanId,
  });
}

export async function dbDeleteMember(businessName: string, memberId: string) {
  const cleanId = (memberId || '').trim();

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    db.members = db.members.filter((m) => m.memberId.toLowerCase() !== cleanId.toLowerCase());
    savePreviewDb(db);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase
        .from('members')
        .delete()
        .eq('organization_id', session.organizationId)
        .eq('member_code', cleanId);
      if (error) throw error;
    });
  }

  removeMemberFromCache(cleanId);
  emitAllInMemory(businessName);

  dbBroadcastEvent(businessName, {
    type: 'membership',
    title: '🗑️ Member Deleted',
    message: `Member #${cleanId} removed from Universal Member Directory.`,
    timestamp: getBruneiFormattedTime(new Date(), true),
    memberId: cleanId,
  });
}

// =====================================================================
// Targeted Single-Record Updates & Deletes (No full-table scans)
// =====================================================================
export async function dbUpdateSale(
  businessName: string,
  saleData: any,
  updates: { paymentMethod?: string; amount?: number; category?: string; customer?: string; phone?: string }
) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const idx = branch.sales.findIndex(
      (s) => (saleData.id && s.id === saleData.id) || (s.timestamp === saleData.timestamp && s.customer === saleData.customer)
    );
    if (idx >= 0) {
      branch.sales[idx] = { ...branch.sales[idx], ...updates };
      savePreviewDb(db);
      emitAllInMemory(businessName);
    }
  } else if (saleData.id) {
    const { supabase, session } = requireSupabaseContext();
    const payload: Record<string, any> = {};
    if (updates.paymentMethod !== undefined) payload.payment_method = updates.paymentMethod;
    if (updates.amount !== undefined) payload.amount = Math.max(0, Number(updates.amount) || 0);
    if (updates.category !== undefined) payload.category = updates.category;
    if (updates.customer !== undefined) payload.customer = updates.customer;
    if (updates.phone !== undefined) payload.phone = updates.phone;

    await withBoundedRetry(async () => {
      const { error } = await supabase.from('sales').update(payload).eq('id', saleData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'pos',
    title: '✏️ Sale Record Updated',
    message: `Updated sale: ${updates.customer || saleData.customer}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbUpdateAttendance(
  businessName: string,
  attData: any,
  updates: { plan?: string; status?: string; name?: string; phone?: string }
) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const idx = branch.attendance.findIndex(
      (a) => (attData.id && a.id === attData.id) || (a.timestamp === attData.timestamp && a.name === attData.name)
    );
    if (idx >= 0) {
      branch.attendance[idx] = { ...branch.attendance[idx], ...updates };
      savePreviewDb(db);
      emitAllInMemory(businessName);
    }
  } else if (attData.id) {
    const { supabase, session } = requireSupabaseContext();
    const payload: Record<string, any> = {};
    if (updates.plan !== undefined) payload.plan = updates.plan;
    if (updates.status !== undefined) payload.status = updates.status;
    if (updates.name !== undefined) payload.name = updates.name;
    if (updates.phone !== undefined) payload.phone = updates.phone;

    await withBoundedRetry(async () => {
      const { error } = await supabase.from('attendance').update(payload).eq('id', attData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'checkin',
    title: '✏️ Attendance Record Updated',
    message: `Updated check-in: ${updates.name || attData.name}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbUpdateExpense(
  businessName: string,
  expData: any,
  updates: { paymentMethod?: string; amount?: number; category?: string; description?: string }
) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    const idx = branch.expenses.findIndex(
      (e) => (expData.id && e.id === expData.id) || (e.timestamp === expData.timestamp && e.description === expData.description)
    );
    if (idx >= 0) {
      branch.expenses[idx] = { ...branch.expenses[idx], ...updates };
      savePreviewDb(db);
      emitAllInMemory(businessName);
    }
  } else if (expData.id) {
    const { supabase, session } = requireSupabaseContext();
    const payload: Record<string, any> = {};
    if (updates.paymentMethod !== undefined) payload.payment_method = updates.paymentMethod;
    if (updates.amount !== undefined) payload.amount = Math.max(0, Number(updates.amount) || 0);
    if (updates.category !== undefined) payload.category = updates.category;
    if (updates.description !== undefined) payload.description = updates.description;

    await withBoundedRetry(async () => {
      const { error } = await supabase.from('expenses').update(payload).eq('id', expData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'expense',
    title: '✏️ Expense Record Updated',
    message: `Updated expense: ${updates.description || expData.description}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbDeleteSale(businessName: string, saleData: any) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.sales = branch.sales.filter(
      (s) => !((saleData.id && s.id === saleData.id) || (s.timestamp === saleData.timestamp && s.customer === saleData.customer && Number(s.amount) === Number(saleData.amount)))
    );
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    if (!saleData.id) return;
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('sales').delete().eq('id', saleData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'pos',
    title: '🗑️ Sale Record Removed',
    message: `Removed sale: ${saleData.customer || 'Transaction'}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbDeleteAttendance(businessName: string, attData: any) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.attendance = branch.attendance.filter(
      (a) => !((attData.id && a.id === attData.id) || (a.timestamp === attData.timestamp && a.name === attData.name))
    );
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    if (!attData.id) return;
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('attendance').delete().eq('id', attData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'checkin',
    title: '🗑️ Check-In Record Removed',
    message: `Removed check-in: ${attData.name || 'Guest'}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbDeleteExpense(businessName: string, expData: any) {
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.expenses = branch.expenses.filter(
      (e) => !((expData.id && e.id === expData.id) || (e.timestamp === expData.timestamp && e.description === expData.description))
    );
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    if (!expData.id) return;
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.from('expenses').delete().eq('id', expData.id).eq('business_id', session.businessId);
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'expense',
    title: '🗑️ Expense Record Removed',
    message: `Removed expense: ${expData.description || expData.category || 'Expense'}`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

// =====================================================================
// Shifts & Reset / Clear Operations
// =====================================================================
export async function dbStartShift(businessName: string, shift: StaffShift) {
  saveStoredActiveShift(shift, businessName);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.activeShift = shift;
    branch.shifts.unshift({ ...shift, status: 'active' });
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('start_shift_atomic', {
        p_business_id: session.businessId,
        p_shift_code: shift.id,
        p_staff_name: shift.staffName,
        p_shift_title: shift.shiftTitle || 'Duty Shift',
        p_start_time: shift.startTime,
        p_start_timestamp: shift.startTimestamp,
        p_starting_float: Number(shift.startingFloat) || 0,
        p_notes: shift.notes || '',
        p_device_id: getDeviceId(),
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'shift',
    title: '🟢 Duty Shift Started',
    message: `${shift.staffName} started shift (${shift.shiftTitle || 'Duty Shift'})!`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbEndShift(businessName: string) {
  saveStoredActiveShift(null, businessName);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    branch.activeShift = null;
    savePreviewDb(db);
    emitAllInMemory(businessName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('end_shift_atomic', {
        p_business_id: session.businessId,
      });
      if (error) throw error;
    });
    emitAllInMemory(businessName);
  }

  dbBroadcastEvent(businessName, {
    type: 'shift',
    title: '🔴 Duty Shift Ended',
    message: 'Active duty shift ended.',
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbResetDemoData(businessName: string) {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const fresh = buildDefaultPreviewSeed(cleanName, db.stores[normalizeStoreKey(cleanName)]?.pinHash || '');
    const slug = normalizeStoreKey(cleanName);
    db.stores[slug] = fresh.stores[slug];
    db.members = fresh.members;
    savePreviewDb(db);
    invalidateMembersCache();
    emitAllInMemory(cleanName);
  } else {
    // In production Supabase, clear branch and seed minimal demo rows cleanly
    await dbClearAllDataToZero(cleanName);
  }

  await dbBroadcastEvent(cleanName, {
    type: 'reset',
    title: '🔄 Database Reset',
    message: 'System database was reset to demo records.',
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

export async function dbClearAllDataToZero(businessName: string) {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  saveStoredActiveShift(null, cleanName);
  try {
    localStorage.removeItem('gym_data_store_v1');
    localStorage.removeItem('gym_terminal_notifications');
  } catch {}

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, cleanName);
    branch.attendance = [];
    branch.sales = [];
    branch.expenses = [];
    branch.shifts = [];
    branch.activeShift = null;
    savePreviewDb(db);
    emitAllInMemory(cleanName);
  } else {
    const { supabase, session } = requireSupabaseContext();
    await withBoundedRetry(async () => {
      const { error } = await supabase.rpc('clear_business_data_to_zero', {
        p_business_id: session.businessId,
      });
      if (error) throw error;
    });
    emitAllInMemory(cleanName);
  }

  await dbBroadcastEvent(cleanName, {
    type: 'reset',
    title: '🧹 Cleared All Data to Zero',
    message: 'All transactions, attendances, expenses, and shifts for this branch have been wiped to zero.',
    timestamp: getBruneiFormattedTime(new Date(), true),
  });
}

// =====================================================================
// Paginated & Selective Queries (Free-Tier Optimized)
// =====================================================================

export async function dbFetchMembersPage(
  params: PaginatedMembersParams = {}
): Promise<PaginatedMembersResult> {
  const page = Math.max(1, params.page || 1);
  const pageSize = Math.min(100, Math.max(10, params.pageSize || 25));
  const search = (params.search || '').trim();
  const statusFilter = params.statusFilter || 'all';
  const cacheKey = `${page}|${pageSize}|${search}|${statusFilter}`;

  if (!params.forceRefresh) {
    const cached = membersPageCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < MEMBERS_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const todayIso = getBruneiTodayIsoDate();
    const allWithStatus = db.members.map((m) => ({
      ...m,
      status: getMemberStatus(m.endDate, todayIso),
    }));

    const statusCounts = {
      total: allWithStatus.length,
      active: allWithStatus.filter((m) => m.status === 'Active').length,
      expiring: allWithStatus.filter((m) => m.status === 'Expiring Soon').length,
      expired: allWithStatus.filter((m) => m.status === 'Expired').length,
    };

    const filtered = allWithStatus.filter((m) => {
      if (statusFilter === 'active' && m.status !== 'Active') return false;
      if (statusFilter === 'expiring' && m.status !== 'Expiring Soon') return false;
      if (statusFilter === 'expired' && m.status !== 'Expired') return false;
      if (search) {
        const q = search.toLowerCase();
        return (
          m.name.toLowerCase().includes(q) ||
          m.phone.toLowerCase().includes(q) ||
          m.memberId.toLowerCase().includes(q) ||
          m.plan.toLowerCase().includes(q)
        );
      }
      return true;
    });

    const start = (page - 1) * pageSize;
    const result: PaginatedMembersResult = {
      members: filtered.slice(start, start + pageSize),
      totalCount: filtered.length,
      page,
      pageSize,
      statusCounts,
    };
    membersPageCache.set(cacheKey, { ts: Date.now(), data: result });
    return result;
  }

  const { supabase, session } = requireSupabaseContext();
  const todayIso = getBruneiTodayIsoDate();
  const plus7Date = new Date(`${todayIso}T00:00:00Z`);
  plus7Date.setUTCDate(plus7Date.getUTCDate() + 7);
  const plus7Iso = plus7Date.toISOString().split('T')[0];

  let query = supabase
    .from('members')
    .select(
      'id, member_code, name, phone, phone_normalized, plan, start_date, end_date, registered_store_name',
      { count: 'exact' }
    )
    .eq('organization_id', session.organizationId);

  if (statusFilter === 'expired') {
    query = query.lt('end_date', todayIso);
  } else if (statusFilter === 'expiring') {
    query = query.gte('end_date', todayIso).lte('end_date', plus7Iso);
  } else if (statusFilter === 'active') {
    query = query.gt('end_date', plus7Iso);
  }

  if (search) {
    const safe = search.replace(/[%_,]/g, '');
    if (safe) {
      query = query.or(
        `name.ilike.%${safe}%,phone.ilike.%${safe}%,member_code.ilike.%${safe}%,plan.ilike.%${safe}%`
      );
    }
  }

  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, count, error } = await query
    .order('start_date', { ascending: false })
    .range(from, to);

  if (error) throw error;

  const result: PaginatedMembersResult = {
    members: (data || []).map(mapMemberRow),
    totalCount: count || 0,
    page,
    pageSize,
  };
  membersPageCache.set(cacheKey, { ts: Date.now(), data: result });
  return result;
}

/**
 * Loads members on-demand in paginated chunks (used for explicit Google Sheets export / Attendance seeding).
 */
export async function dbFetchAllMembers(forceRefresh = false): Promise<Member[]> {
  if (!forceRefresh && cachedMembersList && Date.now() - cachedMembersTimestamp < MEMBERS_CACHE_TTL_MS) {
    return cachedMembersList;
  }

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    cachedMembersList = db.members.map((m) => ({
      ...m,
      status: getMemberStatus(m.endDate),
    }));
    cachedMembersTimestamp = Date.now();
    return cachedMembersList;
  }

  const { supabase, session } = requireSupabaseContext();
  const pageSize = 500;
  let page = 0;
  const all: Member[] = [];

  while (page < 20) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await supabase
      .from('members')
      .select('id, member_code, name, phone, phone_normalized, plan, start_date, end_date, registered_store_name')
      .eq('organization_id', session.organizationId)
      .order('start_date', { ascending: false })
      .range(from, to);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data.map(mapMemberRow));
    if (data.length < pageSize) break;
    page++;
  }

  cachedMembersList = all;
  cachedMembersTimestamp = Date.now();
  return all;
}

/**
 * Date-ranged, paginated cross-store attendance fetch (replaces unbounded collection scans).
 */
export async function fetchAllStoresAttendance(
  stores: string[],
  options: { startDate?: string; endDate?: string; page?: number; pageSize?: number } = {}
): Promise<(AttendanceRecord & { storeName: string })[]> {
  const pageSize = Math.min(500, Math.max(20, options.pageSize || 200));
  const page = Math.max(1, options.page || 1);
  const endDate = options.endDate || getBruneiTodayIsoDate();
  const startDate =
    options.startDate ||
    (() => {
      const d = new Date(`${endDate}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() - 30);
      return d.toISOString().split('T')[0];
    })();

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const records: (AttendanceRecord & { storeName: string })[] = [];
    const targetStores = stores.length > 0 ? stores : Object.values(db.stores).map((s) => s.name);
    for (const s of targetStores) {
      const branch = db.stores[normalizeStoreKey(s)];
      if (!branch) continue;
      for (const a of branch.attendance) {
        const dStr = getRecordDateStr(a.timestamp);
        if (dStr >= startDate && dStr <= endDate) {
          records.push({
            ...mapAttendanceRow(a, branch.name),
            storeName: branch.name,
          });
        }
      }
    }
    records.sort((a, b) => parseToDate(b.timestamp).getTime() - parseToDate(a.timestamp).getTime());
    return records.slice((page - 1) * pageSize, page * pageSize);
  }

  const { supabase, session } = requireSupabaseContext();
  const { minIso } = buildBruneiDateWindowBounds(startDate, 0);
  const { maxIso } = buildBruneiDateWindowBounds(endDate, 0);
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  const { data, error } = await supabase
    .from('attendance')
    .select('id, occurred_at, member_code, name, phone, plan, status, businesses(name)')
    .eq('organization_id', session.organizationId)
    .gte('occurred_at', minIso)
    .lte('occurred_at', maxIso)
    .order('occurred_at', { ascending: false })
    .range(from, to);

  if (error) throw error;

  return (data || []).map((row: any) => ({
    ...mapAttendanceRow(row, row.businesses?.name || stores[0] || 'Binti Gym'),
    storeName: row.businesses?.name || stores[0] || 'Binti Gym',
  }));
}

// =====================================================================
// Chunked Batch Upserts (Google Sheets Pull)
// =====================================================================
export async function dbBatchUpsertMembers(
  businessName: string,
  membersToSave: Member[]
): Promise<{ added: number; updated: number }> {
  const valid = membersToSave.filter((m) => m.name && m.name.trim());
  if (valid.length === 0) return { added: 0, updated: 0 };

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    let added = 0;
    let updated = 0;
    for (const m of valid) {
      const existingIdx = db.members.findIndex(
        (e) =>
          (m.memberId && e.memberId === m.memberId) ||
          (m.phone && e.phone === m.phone) ||
          e.name.toLowerCase().trim() === m.name.toLowerCase().trim()
      );
      const memberId = m.memberId || db.members[existingIdx]?.memberId || generateMemberCode();
      const rec: Member = {
        memberId,
        name: m.name.trim(),
        phone: (m.phone || '').trim(),
        phoneNormalized: normalizePhoneNumber(m.phone || ''),
        plan: m.plan || 'Standard Monthly',
        startDate: m.startDate || getBruneiTodayIsoDate(),
        endDate: m.endDate || '',
        status: getMemberStatus(m.endDate || ''),
        registeredStore: m.registeredStore || businessName,
      };
      if (existingIdx >= 0) {
        db.members[existingIdx] = rec;
        updated++;
      } else {
        db.members.unshift(rec);
        added++;
      }
    }
    savePreviewDb(db);
    invalidateMembersCache();
    emitAllInMemory(businessName);
    return { added, updated };
  }

  const { supabase, session } = requireSupabaseContext();
  const rows = valid.map((m) => ({
    organization_id: session.organizationId,
    member_code: (m.memberId || '').trim() || generateMemberCode(),
    name: m.name.trim(),
    phone: (m.phone || '').trim(),
    phone_normalized: normalizePhoneNumber(m.phone || ''),
    plan: m.plan || 'Standard Monthly',
    start_date: m.startDate || getBruneiTodayIsoDate(),
    end_date: m.endDate || null,
    price: Math.max(0, Number((m as any).price) || 0),
    registered_business_id: session.businessId,
    registered_store_name: m.registeredStore || businessName,
    device_id: getDeviceId(),
  }));

  let added = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const { error } = await supabase
      .from('members')
      .upsert(chunk, { onConflict: 'organization_id,member_code' });
    if (error) throw error;
    added += chunk.length;
  }

  invalidateMembersCache();
  emitAllInMemory(businessName);
  return { added, updated: 0 };
}

export async function dbBatchUpsertSales(
  businessName: string,
  salesToSave: any[]
): Promise<{ added: number; updated: number }> {
  const valid = salesToSave.filter((s) => s.customer || s.category || (s.amount && s.amount > 0));
  if (valid.length === 0) return { added: 0, updated: 0 };

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    let added = 0;
    for (const s of valid) {
      const ts = toIsoTimestampString(s.timestamp || s.createdAt || s.time);
      const exists = branch.sales.some(
        (e) =>
          getRecordDateStr(e.timestamp) === getRecordDateStr(ts) &&
          (e.customer || '').toLowerCase() === (s.customer || '').toLowerCase() &&
          Math.abs(Number(e.amount) - Number(s.amount)) < 0.01
      );
      if (!exists) {
        branch.sales.unshift({
          id: `sale-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: ts,
          category: s.category || 'General',
          customer: s.customer || 'Walk-in Guest',
          phone: s.phone || '',
          paymentMethod: s.paymentMethod || s.payment || 'Cash',
          amount: Math.max(0, Number(s.amount) || 0),
          staff: s.staff || 'Duty Staff',
        });
        added++;
      }
    }
    savePreviewDb(db);
    emitAllInMemory(businessName);
    return { added, updated: 0 };
  }

  const { supabase, session } = requireSupabaseContext();
  const rows = valid.map((s) => ({
    business_id: session.businessId,
    occurred_at: toIsoTimestampString(s.timestamp || s.createdAt || s.time),
    category: s.category || 'General',
    customer: s.customer || 'Walk-in Guest',
    phone: s.phone || '',
    payment_method: s.paymentMethod || s.payment || 'Cash',
    amount: Math.max(0, Number(s.amount) || 0),
    staff_name: s.staff || 'Duty Staff',
    device_id: getDeviceId(),
  }));

  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from('sales').insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
  emitAllInMemory(businessName);
  return { added: rows.length, updated: 0 };
}

export async function dbBatchUpsertExpenses(
  businessName: string,
  expensesToSave: any[]
): Promise<{ added: number; updated: number }> {
  const valid = expensesToSave.filter((e) => e.description || e.category || (e.amount && e.amount > 0));
  if (valid.length === 0) return { added: 0, updated: 0 };

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    let added = 0;
    for (const exp of valid) {
      const ts = toIsoTimestampString(exp.timestamp || exp.createdAt || exp.time);
      const exists = branch.expenses.some(
        (e) =>
          getRecordDateStr(e.timestamp) === getRecordDateStr(ts) &&
          (e.description || '').toLowerCase() === (exp.description || '').toLowerCase() &&
          Math.abs(Number(e.amount) - Number(exp.amount)) < 0.01
      );
      if (!exists) {
        branch.expenses.unshift({
          id: `exp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: ts,
          category: exp.category || 'General',
          description: exp.description || 'General Expense',
          paymentMethod: exp.paymentMethod || exp.payment || 'Cash',
          amount: Math.max(0, Number(exp.amount) || 0),
          staff: exp.staff || 'Duty Staff',
        });
        added++;
      }
    }
    savePreviewDb(db);
    emitAllInMemory(businessName);
    return { added, updated: 0 };
  }

  const { supabase, session } = requireSupabaseContext();
  const rows = valid.map((exp) => ({
    business_id: session.businessId,
    occurred_at: toIsoTimestampString(exp.timestamp || exp.createdAt || exp.time),
    category: exp.category || 'General',
    description: exp.description || 'General Expense',
    payment_method: exp.paymentMethod || exp.payment || 'Cash',
    amount: Math.max(0, Number(exp.amount) || 0),
    staff_name: exp.staff || 'Duty Staff',
    device_id: getDeviceId(),
  }));

  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from('expenses').insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
  emitAllInMemory(businessName);
  return { added: rows.length, updated: 0 };
}

export async function dbBatchUpsertAttendance(
  businessName: string,
  attendanceToSave: any[]
): Promise<{ added: number; updated: number }> {
  const valid = attendanceToSave.filter((a) => a.name && a.name.trim());
  if (valid.length === 0) return { added: 0, updated: 0 };

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, businessName);
    let added = 0;
    for (const a of valid) {
      const ts = toIsoTimestampString(a.timestamp || a.createdAt || a.time);
      const exists = branch.attendance.some(
        (e) =>
          getRecordDateStr(e.timestamp) === getRecordDateStr(ts) &&
          (e.name || '').toLowerCase() === (a.name || '').toLowerCase()
      );
      if (!exists) {
        branch.attendance.unshift({
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: ts,
          name: a.name.trim(),
          phone: a.phone || '',
          plan: a.plan || 'Standard Monthly',
          status: a.status || 'Active',
          memberId: a.memberId || (a.plan?.toLowerCase().includes('walk-in') ? 'GUEST' : undefined),
          storeName: branch.name,
        });
        added++;
      }
    }
    savePreviewDb(db);
    emitAllInMemory(businessName);
    return { added, updated: 0 };
  }

  const { supabase, session } = requireSupabaseContext();
  const rows = valid.map((a) => ({
    business_id: session.businessId,
    organization_id: session.organizationId,
    occurred_at: toIsoTimestampString(a.timestamp || a.createdAt || a.time),
    name: a.name.trim(),
    phone: a.phone || '',
    plan: a.plan || 'Standard Monthly',
    status: a.status || 'Active',
    member_code: a.memberId || (a.plan?.toLowerCase().includes('walk-in') ? 'GUEST' : null),
    device_id: getDeviceId(),
  }));

  for (let i = 0; i < rows.length; i += 100) {
    const { error } = await supabase.from('attendance').insert(rows.slice(i, i + 100));
    if (error) throw error;
  }
  emitAllInMemory(businessName);
  return { added: rows.length, updated: 0 };
}

export async function dbBatchImportAllHistoricalLogs(
  businessName: string,
  data: {
    members?: Member[];
    sales?: any[];
    expenses?: any[];
    attendance?: any[];
  }
) {
  const [members, sales, expenses, attendance] = await Promise.all([
    data.members?.length ? dbBatchUpsertMembers(businessName, data.members) : { added: 0, updated: 0 },
    data.sales?.length ? dbBatchUpsertSales(businessName, data.sales) : { added: 0, updated: 0 },
    data.expenses?.length ? dbBatchUpsertExpenses(businessName, data.expenses) : { added: 0, updated: 0 },
    data.attendance?.length ? dbBatchUpsertAttendance(businessName, data.attendance) : { added: 0, updated: 0 },
  ]);

  dbBroadcastEvent(businessName, {
    type: 'membership',
    title: '📥 Full Historical Data Restored',
    message: `Imported ${members.added + members.updated} members, ${sales.added} sales, ${expenses.added} expenses, and ${attendance.added} check-ins.`,
    timestamp: getBruneiFormattedTime(new Date(), true),
  });

  return { members, sales, expenses, attendance };
}

// =====================================================================
// Google Spreadsheet Settings (Non-Secret Metadata & Webhook URL Only)
// =====================================================================
export async function dbGetStoreSpreadsheet(businessName?: string): Promise<SpreadsheetInfo | null> {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  const storeKey = normalizeStoreKey(cleanName);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = db.stores[storeKey];
    if (branch?.spreadsheet) return branch.spreadsheet;
    try {
      const local = localStorage.getItem(`gym_spreadsheet_${storeKey}`);
      return local ? JSON.parse(local) : null;
    } catch {
      return null;
    }
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    const { data, error } = await supabase
      .from('business_integrations')
      .select('spreadsheet_id, spreadsheet_url, spreadsheet_title')
      .eq('business_id', session.businessId)
      .maybeSingle();

    if (!error && data?.spreadsheet_id) {
      const info: SpreadsheetInfo = {
        spreadsheetId: data.spreadsheet_id,
        spreadsheetUrl: data.spreadsheet_url || `https://docs.google.com/spreadsheets/d/${data.spreadsheet_id}`,
        title: data.spreadsheet_title || `${cleanName} - Management & Sales Log`,
      };
      try {
        localStorage.setItem(`gym_spreadsheet_${storeKey}`, JSON.stringify(info));
      } catch {}
      return info;
    }
  } catch (e) {
    console.warn('Error fetching store spreadsheet info:', e);
  }

  try {
    const local = localStorage.getItem(`gym_spreadsheet_${storeKey}`);
    return local ? JSON.parse(local) : null;
  } catch {
    return null;
  }
}

export async function dbSaveStoreSpreadsheet(businessName: string, info: SpreadsheetInfo): Promise<void> {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  const storeKey = normalizeStoreKey(cleanName);
  try {
    localStorage.setItem(`gym_spreadsheet_${storeKey}`, JSON.stringify(info));
  } catch {}

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, cleanName);
    branch.spreadsheet = info;
    savePreviewDb(db);
    return;
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    await supabase.from('business_integrations').upsert(
      {
        business_id: session.businessId,
        spreadsheet_id: info.spreadsheetId,
        spreadsheet_url: info.spreadsheetUrl,
        spreadsheet_title: info.title,
      },
      { onConflict: 'business_id' }
    );
  } catch (e) {
    console.warn('Error saving store spreadsheet info:', e);
  }
}

// Keep Google OAuth access tokens ephemeral in client memory instead of writing tokens to DB
let ephemeralGoogleAuth: { token: string | null; user: any | null } = { token: null, user: null };

export async function dbSaveStoreSpreadsheetAuth(
  _businessName: string,
  token: string,
  user?: any
): Promise<void> {
  ephemeralGoogleAuth = { token, user: user || null };
}

export async function dbGetStoreSpreadsheetAuth(
  _businessName?: string
): Promise<{ token: string | null; user: any | null }> {
  return ephemeralGoogleAuth;
}

export async function dbSaveStoreWebhookUrl(businessName: string, webhookUrl: string): Promise<void> {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  const storeKey = normalizeStoreKey(cleanName);
  const cleanUrl = webhookUrl.trim();
  try {
    localStorage.setItem(`gym_webhook_${storeKey}`, cleanUrl);
  } catch {}

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, cleanName);
    branch.webhookUrl = cleanUrl;
    savePreviewDb(db);
    return;
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    await supabase.from('business_integrations').upsert(
      {
        business_id: session.businessId,
        apps_script_webhook_url: cleanUrl,
      },
      { onConflict: 'business_id' }
    );
  } catch (e) {
    console.warn('Error saving store webhook URL:', e);
  }
}

export async function dbGetStoreWebhookUrl(businessName?: string): Promise<string | null> {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  const storeKey = normalizeStoreKey(cleanName);

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = db.stores[storeKey];
    if (branch?.webhookUrl) return branch.webhookUrl;
    try {
      return localStorage.getItem(`gym_webhook_${storeKey}`);
    } catch {
      return null;
    }
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    const { data, error } = await supabase
      .from('business_integrations')
      .select('apps_script_webhook_url')
      .eq('business_id', session.businessId)
      .maybeSingle();

    if (!error && data?.apps_script_webhook_url) {
      try {
        localStorage.setItem(`gym_webhook_${storeKey}`, data.apps_script_webhook_url);
      } catch {}
      return data.apps_script_webhook_url;
    }
  } catch (e) {
    console.warn('Error getting store webhook URL:', e);
  }

  try {
    return localStorage.getItem(`gym_webhook_${storeKey}`);
  } catch {
    return null;
  }
}

export async function dbClearStoreSpreadsheet(businessName: string): Promise<void> {
  const cleanName = (businessName || getStoredBusinessName() || 'Binti Gym').trim();
  const storeKey = normalizeStoreKey(cleanName);
  ephemeralGoogleAuth = { token: null, user: null };
  try {
    localStorage.removeItem(`gym_spreadsheet_${storeKey}`);
    localStorage.removeItem(`gym_webhook_${storeKey}`);
  } catch {}

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, cleanName);
    branch.spreadsheet = null;
    branch.webhookUrl = null;
    savePreviewDb(db);
    return;
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    await supabase
      .from('business_integrations')
      .update({
        spreadsheet_id: null,
        spreadsheet_url: null,
        spreadsheet_title: null,
        apps_script_webhook_url: null,
      })
      .eq('business_id', session.businessId);
  } catch (e) {
    console.warn('Error clearing store spreadsheet info:', e);
  }
}

// =====================================================================
// On-Demand Full Store Export (ONLY for Google Sheets Push!)
// =====================================================================
export async function fetchCloudStore(businessName?: string): Promise<GymDataStore | null> {
  const biz = (businessName || getStoredBusinessName() || 'Binti Gym').trim();

  if (!isSupabaseConfigured()) {
    const db = loadPreviewDb();
    const branch = ensurePreviewBranch(db, biz);
    return {
      members: db.members,
      attendance: branch.attendance,
      sales: branch.sales,
      expenses: branch.expenses,
      registeredStaff: branch.staff,
      activeShift: branch.activeShift,
      staffPin: '',
      availableStores: Object.values(db.stores).map((s) => s.name),
    };
  }

  try {
    const { supabase, session } = requireSupabaseContext();
    const fetchPaged = async (table: string, selectCols: string, filterCol: string, filterVal: string) => {
      const pageSize = 1000;
      const all: any[] = [];
      for (let page = 0; page < 20; page++) {
        const from = page * pageSize;
        const to = from + pageSize - 1;
        const { data, error } = await supabase
          .from(table)
          .select(selectCols)
          .eq(filterCol, filterVal)
          .order('occurred_at', { ascending: false })
          .range(from, to);
        if (error) throw error;
        if (!data || data.length === 0) break;
        all.push(...data);
        if (data.length < pageSize) break;
      }
      return all;
    };

    const [members, attRows, salesRows, expRows, staffRes, stores] = await Promise.all([
      dbFetchAllMembers(true),
      fetchPaged('attendance', 'id, occurred_at, member_code, name, phone, plan, status', 'business_id', session.businessId),
      fetchPaged('sales', 'id, occurred_at, category, customer, phone, payment_method, amount, staff_name', 'business_id', session.businessId),
      fetchPaged('expenses', 'id, occurred_at, category, description, payment_method, amount, staff_name', 'business_id', session.businessId),
      supabase.from('staff').select('id, staff_code, name, phone, registered_at').eq('business_id', session.businessId),
      fetchStoresFromCloud(),
    ]);

    return {
      members,
      attendance: attRows.map((r) => mapAttendanceRow(r, biz)),
      sales: salesRows.map(mapSaleRow),
      expenses: expRows.map(mapExpenseRow),
      registeredStaff: (staffRes.data || []).map((s: any) => ({
        id: s.staff_code || s.id,
        name: s.name,
        phone: s.phone || '',
        pin: '',
        registeredAt: s.registered_at || '',
      })),
      activeShift: getStoredActiveShift(biz),
      staffPin: '',
      availableStores: stores,
    };
  } catch (err) {
    console.error('fetchCloudStore error:', err);
    return null;
  }
}

// =====================================================================
// Legacy Compatibility Shims
// =====================================================================
export async function broadcastLiveSync(
  eventData?: SyncEventPayload,
  _store?: GymDataStore,
  businessName?: string
): Promise<void> {
  const biz = businessName || getStoredBusinessName() || 'Binti Gym';
  if (eventData) {
    await dbBroadcastEvent(biz, eventData);
  }
}

export function subscribeLiveSync(
  onUpdate: (dashboard: DashboardData, event?: SyncEventPayload, isRemote?: boolean) => void,
  onStatusChange?: (status: 'connected' | 'reconnecting' | 'offline') => void,
  businessName?: string,
  viewDate?: string
): () => void {
  const biz = businessName || getStoredBusinessName() || 'Binti Gym';
  return subscribeSupabaseBusiness(biz, onUpdate, onStatusChange, viewDate);
}

export function loadClientStore(): GymDataStore {
  try {
    const raw = localStorage.getItem('gym_data_store_v1');
    if (raw) return JSON.parse(raw);
  } catch {}
  return {
    members: [],
    attendance: [],
    expenses: [],
    sales: [],
    registeredStaff: [],
    activeShift: null,
    staffPin: '',
  };
}

export function saveClientStoreLocally(store: GymDataStore): void {
  try {
    localStorage.setItem('gym_data_store_v1', JSON.stringify(store));
  } catch {}
}

export async function saveClientStore(
  store: GymDataStore,
  event?: SyncEventPayload,
  businessName?: string
): Promise<void> {
  saveClientStoreLocally(store);
  if (event) {
    await broadcastLiveSync(event, store, businessName);
  }
}

export function getClientDashboardData(store: GymDataStore, viewDateStr?: string): DashboardData {
  return computeDashboardFromCollections(
    viewDateStr || getBruneiTodayIsoDate(),
    store.members || [],
    store.attendance || [],
    store.sales || [],
    store.expenses || [],
    store.registeredStaff || [],
    store.activeShift || null,
    store.staffPin || '',
    store.availableStores || ['Binti Gym']
  );
}
