import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  FileSpreadsheet,
  RefreshCw,
  ExternalLink,
  CheckCircle2,
  AlertCircle,
  ShieldCheck,
  LogOut,
  Sparkles,
  Calendar,
  Users,
  DollarSign,
  ClipboardList,
  Eye,
  TrendingUp,
  CreditCard,
  Smartphone,
  Coins,
  Store,
  Link2,
  PlusCircle,
  Unlink,
  Settings2,
  Check,
  Copy,
  Globe,
  Download,
  ArrowDownToLine,
  Layers,
  HelpCircle,
  Trash2,
  RotateCcw
} from 'lucide-react';
import {
  initAuth,
  googleSignIn,
  googleSignInRedirect,
  googleSignOut,
  getAccessToken,
  setManualAccessToken,
  isMobileDevice,
  isIOS,
  AuthUser
} from '../../lib/googleAuth';
import {
  findOrCreateGymSpreadsheet,
  createNewStoreSpreadsheet,
  verifyAndGetSpreadsheetInfo,
  extractSpreadsheetIdFromInput,
  syncDataToGoogleSheets,
  fetchMembersFromGoogleSheets,
  fetchSalesFromGoogleSheets,
  fetchExpensesFromGoogleSheets,
  fetchAttendanceFromGoogleSheets,
  fetchAllLogsFromGoogleSheets,
  calculateDailySummaryMetrics,
  SpreadsheetInfo
} from '../../lib/sheetsSync';
import {
  dbBatchUpsertMembers,
  dbBatchUpsertSales,
  dbBatchUpsertExpenses,
  dbBatchUpsertAttendance,
  dbBatchImportAllHistoricalLogs,
  dbGetStoreSpreadsheet,
  dbSaveStoreSpreadsheet,
  dbClearStoreSpreadsheet,
  dbClearAllDataToZero,
  dbGetStoreSpreadsheetAuth,
  dbSaveStoreSpreadsheetAuth,
  dbFetchAllMembers,
  invalidateMembersCache,
  fetchCloudStore
} from '../../lib/supabaseSync';
import { DashboardData, Member } from '../../types';

interface GoogleSheetsTabProps {
  dashboardData: DashboardData;
  currentStore?: string;
  onMembersImported?: (members: Member[]) => void;
}

export const GoogleSheetsTab: React.FC<GoogleSheetsTabProps> = ({ dashboardData, currentStore, onMembersImported }) => {
  const effectiveStore = (currentStore || 'Binti Gym').trim();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [spreadsheet, setSpreadsheet] = useState<SpreadsheetInfo | null>(null);
  const [isLoadingSpreadsheet, setIsLoadingSpreadsheet] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isPullingAll, setIsPullingAll] = useState(false);
  const [isPullingMembers, setIsPullingMembers] = useState(false);
  const [isPullingSales, setIsPullingSales] = useState(false);
  const [isPullingExpenses, setIsPullingExpenses] = useState(false);
  const [isPullingAttendance, setIsPullingAttendance] = useState(false);
  const [showConfigOptions, setShowConfigOptions] = useState(false);
  const [customSheetInput, setCustomSheetInput] = useState('');
  const [isSavingCustomSheet, setIsSavingCustomSheet] = useState(false);
  const [isCreatingNewSheet, setIsCreatingNewSheet] = useState(false);

  // Cloud-synced token (from another staff device or computer)
  const [cloudToken, setCloudToken] = useState<string | null>(null);
  const [cloudAuthEmail, setCloudAuthEmail] = useState<string | null>(null);

  const [lastSynced, setLastSynced] = useState<string | null>(() => {
    return localStorage.getItem(`last_sheets_sync_time_${effectiveStore}`);
  });
  const [showConfirmModal, setShowConfirmModal] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const [copiedDomain, setCopiedDomain] = useState(false);
  const [showManualToken, setShowManualToken] = useState(false);
  const [manualTokenInput, setManualTokenInput] = useState('');
  const [manualEmailInput, setManualEmailInput] = useState('');
  const [isSubmittingManualToken, setIsSubmittingManualToken] = useState(false);
  const [showWipeZeroModal, setShowWipeZeroModal] = useState(false);
  const [isWipingDatabase, setIsWipingDatabase] = useState(false);
  const [showMobileTips, setShowMobileTips] = useState(false);

  const isMobile = typeof window !== 'undefined' ? isMobileDevice() : false;
  const isApple = typeof window !== 'undefined' ? isIOS() : false;

  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';

  const handleManualTokenSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualTokenInput.trim()) return;
    setIsSubmittingManualToken(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const cleanToken = manualTokenInput.trim();
      const res = await setManualAccessToken(cleanToken, manualEmailInput.trim() || 'gym-manager@google.com');
      setUser(res.user);
      setToken(res.accessToken);
      await loadSpreadsheetForStore(res.accessToken, effectiveStore);
      // Save cloud auth so other tablets inherit it
      await dbSaveStoreSpreadsheetAuth(effectiveStore, res.accessToken, res.user);
      setSuccessMsg('Successfully connected Google Workspace with provided OAuth token and saved for all devices!');
      setShowManualToken(false);
    } catch (err: any) {
      console.error('Failed manual token auth:', err);
      setErrorMsg(err.message || 'Failed to authenticate with the provided token.');
    } finally {
      setIsSubmittingManualToken(false);
    }
  };

  const handleCopyDomain = () => {
    if (currentHost) {
      navigator.clipboard.writeText(currentHost);
      setCopiedDomain(true);
      setTimeout(() => setCopiedDomain(false), 3000);
    }
  };

  // Compute live Daily Summary Report metrics
  const summaryMetrics = useMemo(() => {
    return calculateDailySummaryMetrics(dashboardData);
  }, [dashboardData]);

  const fmtCurrency = (val: number) => `$${(Number(val) || 0).toFixed(2)}`;

  const loadSpreadsheetForStore = useCallback(async (accessToken: string | null | undefined, storeName: string, customId?: string) => {
    setIsLoadingSpreadsheet(true);
    setErrorMsg(null);
    try {
      // 1. Check if store already has a linked sheet in Supabase
      const stored = await dbGetStoreSpreadsheet(storeName);
      const targetId = customId || stored?.spreadsheetId;

      if (accessToken) {
        const info = await findOrCreateGymSpreadsheet(accessToken, storeName, targetId);
        setSpreadsheet(info);
        await dbSaveStoreSpreadsheet(storeName, info);
      } else if (targetId) {
        const verified = await verifyAndGetSpreadsheetInfo(null, targetId);
        setSpreadsheet(verified);
      } else if (stored) {
        setSpreadsheet(stored);
      }

      // Load store-specific last sync time
      const savedTime = localStorage.getItem(`last_sheets_sync_time_${storeName}`);
      setLastSynced(savedTime || null);
    } catch (err: any) {
      console.error('Failed to load store spreadsheet:', err);
      if (accessToken) {
        setErrorMsg(err.message || `Unable to access Google Drive/Sheets for ${storeName}. Please check permissions.`);
      }
    } finally {
      setIsLoadingSpreadsheet(false);
    }
  }, []);

  // Preload store spreadsheet and integration config from Supabase on mount
  useEffect(() => {
    dbGetStoreSpreadsheet(effectiveStore).then((stored) => {
      if (stored) {
        setSpreadsheet(stored);
      }
    }).catch(() => {});

    dbGetStoreSpreadsheetAuth(effectiveStore).then((savedAuth) => {
      if (savedAuth?.token) {
        setCloudToken(savedAuth.token);
        if (savedAuth.user?.email) {
          setCloudAuthEmail(savedAuth.user.email);
        }
      }
    }).catch(() => {});
  }, [effectiveStore]);

  // Initialize Auth state
  useEffect(() => {
    const unsubscribe = initAuth(
      (currentUser, accessToken) => {
        setUser(currentUser);
        setToken(accessToken);
        loadSpreadsheetForStore(accessToken, effectiveStore);
      },
      () => {
        setUser(null);
        setToken(null);
      }
    );
    return () => unsubscribe();
  }, [effectiveStore, loadSpreadsheetForStore]);

  // When store changes while signed in, reload the store's dedicated spreadsheet
  useEffect(() => {
    if (token) {
      loadSpreadsheetForStore(token, effectiveStore);
    }
  }, [effectiveStore, token, loadSpreadsheetForStore]);

  const handleSignIn = async () => {
    setIsSigningIn(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const result = await googleSignIn();
      if (result) {
        setUser(result.user);
        setToken(result.accessToken);
        await loadSpreadsheetForStore(result.accessToken, effectiveStore);
        // Keep Google OAuth token ephemeral in memory for this session
        await dbSaveStoreSpreadsheetAuth(effectiveStore, result.accessToken, result.user);
        setCloudToken(result.accessToken);
        setCloudAuthEmail(result.user.email);
        setSuccessMsg(`Signed in as ${result.user.email}. Authorization synced across all store devices!`);
      }
    } catch (err: any) {
      console.error('Login error:', err);
      setErrorMsg(err.message || 'Google Sign-In failed or was cancelled.');
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleMobileRedirectSignIn = async () => {
    setIsSigningIn(true);
    setErrorMsg(null);
    try {
      await googleSignInRedirect();
    } catch (err: any) {
      console.error('Redirect sign in error:', err);
      setErrorMsg(err.message || 'Mobile redirect sign-in failed. Please use Option 3: Apps Script Webhook (recommended for iPad).');
      setIsSigningIn(false);
    }
  };

  const handleSignOut = async () => {
    await googleSignOut();
    setUser(null);
    setToken(null);
    setSuccessMsg('Signed out of Google Workspace.');
  };

  const handleCreateDedicatedStoreSheet = async () => {
    let activeToken = token || getAccessToken() || cloudToken;
    if (!activeToken) {
      setErrorMsg('Google session required to create new files in your Google Drive. Please sign in to Google or use the Apps Script Webhook.');
      return;
    }

    setIsCreatingNewSheet(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const newSheet = await createNewStoreSpreadsheet(activeToken, effectiveStore);
      setSpreadsheet(newSheet);
      await dbSaveStoreSpreadsheet(effectiveStore, newSheet);
      setSuccessMsg(`Created and connected new dedicated spreadsheet: "${newSheet.title}" for ${effectiveStore}!`);
      setShowConfigOptions(false);
    } catch (err: any) {
      console.error('Failed to create dedicated sheet:', err);
      setErrorMsg(err.message || 'Failed to create new spreadsheet.');
    } finally {
      setIsCreatingNewSheet(false);
    }
  };

  const handleLinkCustomSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customSheetInput.trim()) return;

    let activeToken = token || getAccessToken() || cloudToken;
    setIsSavingCustomSheet(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const cleanId = extractSpreadsheetIdFromInput(customSheetInput);
      const verified = await verifyAndGetSpreadsheetInfo(activeToken, cleanId);
      setSpreadsheet(verified);
      await dbSaveStoreSpreadsheet(effectiveStore, verified);
      setSuccessMsg(`Successfully linked spreadsheet: "${verified.title}" to ${effectiveStore}!`);
      setCustomSheetInput('');
      setShowConfigOptions(false);
    } catch (err: any) {
      console.error('Failed to link custom spreadsheet:', err);
      setErrorMsg(err.message || 'Invalid spreadsheet ID or URL. Ensure your Google account has access to it or the link is shared.');
    } finally {
      setIsSavingCustomSheet(false);
    }
  };

  const handleUnlinkStoreSheet = async () => {
    try {
      await dbClearStoreSpreadsheet(effectiveStore);
      setSpreadsheet(null);
      setSuccessMsg(`Unlinked spreadsheet for ${effectiveStore}. You can now link or create a new sheet.`);
      setShowConfigOptions(false);
      let activeToken = token || getAccessToken() || cloudToken;
      if (activeToken) {
        loadSpreadsheetForStore(activeToken, effectiveStore);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to unlink spreadsheet.');
    }
  };

  const handleTriggerSync = () => {
    let activeToken = token || getAccessToken() || cloudToken;
    if (!activeToken) {
      setErrorMsg('Direct Push to Google Sheets requires Google Sign-In with write permission. Please sign in to your Google Account above.');
      return;
    }
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    setShowConfirmModal(true);
  };

  const executeSync = async () => {
    setShowConfirmModal(false);
    let activeToken = token || getAccessToken() || cloudToken;
    if (!activeToken || !spreadsheet) {
      setErrorMsg('Google session expired. Please sign in again.');
      return;
    }

    setIsSyncing(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      // 1. Fetch complete, latest data from Supabase on-demand for full export
      const [cloudStore, freshMembers] = await Promise.all([
        fetchCloudStore(effectiveStore),
        dbFetchAllMembers(true),
      ]);
      
      const allMembers = freshMembers.length > 0 ? freshMembers : (cloudStore?.members || dashboardData.members || []);
      const allSales = cloudStore ? cloudStore.sales : (dashboardData.store?.sales || dashboardData.todaySales || []);
      const allExpenses = cloudStore ? cloudStore.expenses : (dashboardData.store?.expenses || dashboardData.todayExpenses || []);
      const allAttendance = cloudStore ? cloudStore.attendance : (dashboardData.store?.attendance || dashboardData.todayAttendance || []);

      const fullDataToPush: DashboardData = {
        ...dashboardData,
        members: allMembers,
        store: {
          ...dashboardData.store,
          members: allMembers,
          sales: allSales,
          expenses: allExpenses,
          attendance: allAttendance,
          registeredStaff: cloudStore?.registeredStaff || dashboardData.store?.registeredStaff || dashboardData.registeredStaff || [],
          activeShift: cloudStore?.activeShift ?? dashboardData.store?.activeShift ?? dashboardData.activeShift ?? null,
          staffPin: cloudStore?.staffPin || dashboardData.store?.staffPin || dashboardData.staffPin || '',
          availableStores: cloudStore?.availableStores || dashboardData.store?.availableStores || dashboardData.availableStores || [effectiveStore],
        }
      };

      await syncDataToGoogleSheets(activeToken, spreadsheet.spreadsheetId, fullDataToPush);

      const nowStr = new Date().toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      setLastSynced(nowStr);
      localStorage.setItem(`last_sheets_sync_time_${effectiveStore}`, nowStr);
      
      const totalSales = fullDataToPush.store?.sales?.length || fullDataToPush.todaySales.length;
      const totalCheckIns = fullDataToPush.store?.attendance?.length || fullDataToPush.todayAttendance.length;
      const totalMembers = fullDataToPush.store?.members?.length || fullDataToPush.members.length;
      const totalExpenses = fullDataToPush.store?.expenses?.length || fullDataToPush.todayExpenses.length;

      setSuccessMsg(`🎉 Successfully pushed all past & current data for ${effectiveStore} (${totalSales} sales, ${totalCheckIns} check-ins, ${totalMembers} members, ${totalExpenses} expenses) + Daily & Monthly Summaries to "${spreadsheet.title}" at ${nowStr}!`);
    } catch (err: any) {
      console.error('Sync failed:', err);
      setErrorMsg(err.message || 'Failed to sync data to Google Sheets.');
    } finally {
      setIsSyncing(false);
    }
  };

  // 1-Click Import of ALL logs from Google Sheets (Sales, Expenses, Attendance, Members)
  const handlePullAllLogs = async () => {
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    let activeToken = token || getAccessToken() || cloudToken;

    setIsPullingAll(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const allData = await fetchAllLogsFromGoogleSheets(activeToken, spreadsheet.spreadsheetId);
      const totalRowsFound = allData.sales.length + allData.expenses.length + allData.attendance.length + allData.members.length;

      if (totalRowsFound === 0) {
        if (!activeToken) {
          setErrorMsg('No log rows found in this Google Sheet. If your sheet is private, please set link sharing to "Anyone with the link can view" or sign in with your Google Account.');
        } else {
          setErrorMsg('No log rows found across your Google Sheets tabs (Sales Log, Expenses Log, Check-In Log, Members Directory). Please check tab names.');
        }
        return;
      }

      const res = await dbBatchImportAllHistoricalLogs(effectiveStore, allData);

      // Invalidate memory cache and fetch updated members
      invalidateMembersCache();
      const freshMembers = await dbFetchAllMembers(true);

      const parts: string[] = [];
      if (allData.sales.length > 0) parts.push(`${res.sales.added} sales added (${res.sales.updated} updated)`);
      if (allData.expenses.length > 0) parts.push(`${res.expenses.added} expenses added (${res.expenses.updated} updated)`);
      if (allData.attendance.length > 0) parts.push(`${res.attendance.added} check-ins added (${res.attendance.updated} updated)`);
      if (allData.members.length > 0) parts.push(`${res.members.added} members added (${res.members.updated} updated)`);

      setSuccessMsg(`🎉 Successfully imported from Google Sheets into ${effectiveStore} Terminal: ${parts.join(', ')}! All logs and analytics updated in real-time.`);
      if (onMembersImported) {
        onMembersImported(freshMembers.length > 0 ? freshMembers : allData.members);
      }
    } catch (err: any) {
      console.error('Failed to import logs from Google Sheets:', err);
      setErrorMsg(err.message || 'Failed to import logs from Google Sheets.');
    } finally {
      setIsPullingAll(false);
    }
  };

  // Pull individual Sales Log
  const handlePullSales = async () => {
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    let activeToken = token || getAccessToken() || cloudToken;

    setIsPullingSales(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const sales = await fetchSalesFromGoogleSheets(activeToken, spreadsheet.spreadsheetId);
      if (sales.length === 0) {
        setSuccessMsg('No sales rows found in "Sales Log" tab of your Google Sheet.');
        return;
      }
      const res = await dbBatchUpsertSales(effectiveStore, sales);
      setSuccessMsg(`🎉 Successfully pulled Sales Log from Google Sheet: Added ${res.added} new sales record(s) and updated ${res.updated} existing record(s) for ${effectiveStore}!`);
    } catch (err: any) {
      console.error('Failed to pull sales:', err);
      setErrorMsg(err.message || 'Failed to pull Sales Log from Google Sheet.');
    } finally {
      setIsPullingSales(false);
    }
  };

  // Pull individual Expenses Log
  const handlePullExpenses = async () => {
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    let activeToken = token || getAccessToken() || cloudToken;

    setIsPullingExpenses(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const expenses = await fetchExpensesFromGoogleSheets(activeToken, spreadsheet.spreadsheetId);
      if (expenses.length === 0) {
        setSuccessMsg('No expense rows found in "Expenses Log" tab of your Google Sheet.');
        return;
      }
      const res = await dbBatchUpsertExpenses(effectiveStore, expenses);
      setSuccessMsg(`🎉 Successfully pulled Expenses Log from Google Sheet: Added ${res.added} new expense record(s) and updated ${res.updated} existing record(s) for ${effectiveStore}!`);
    } catch (err: any) {
      console.error('Failed to pull expenses:', err);
      setErrorMsg(err.message || 'Failed to pull Expenses Log from Google Sheet.');
    } finally {
      setIsPullingExpenses(false);
    }
  };

  // Pull individual Check-In Log
  const handlePullAttendance = async () => {
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    let activeToken = token || getAccessToken() || cloudToken;

    setIsPullingAttendance(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const att = await fetchAttendanceFromGoogleSheets(activeToken, spreadsheet.spreadsheetId);
      if (att.length === 0) {
        setSuccessMsg('No check-in rows found in "Check-In Log" tab of your Google Sheet.');
        return;
      }
      const res = await dbBatchUpsertAttendance(effectiveStore, att);
      setSuccessMsg(`🎉 Successfully pulled Check-In Log from Google Sheet: Added ${res.added} new visit(s) and updated ${res.updated} existing record(s) for ${effectiveStore}!`);
    } catch (err: any) {
      console.error('Failed to pull check-ins:', err);
      setErrorMsg(err.message || 'Failed to pull Check-In Log from Google Sheet.');
    } finally {
      setIsPullingAttendance(false);
    }
  };

  // Pull Members Directory
  const handlePullMembers = async () => {
    if (!spreadsheet) {
      setErrorMsg('Please connect or link a Google Sheet first.');
      return;
    }
    let activeToken = token || getAccessToken() || cloudToken;

    setIsPullingMembers(true);
    setErrorMsg(null);
    setSuccessMsg(null);

    try {
      const pulledMembers = await fetchMembersFromGoogleSheets(activeToken, spreadsheet.spreadsheetId);
      if (pulledMembers.length === 0) {
        setSuccessMsg('No member rows found in "Members Directory" tab of your Google Sheet.');
        return;
      }

      const res = await dbBatchUpsertMembers(effectiveStore, pulledMembers);
      
      // Invalidate memory cache and fetch the complete fresh list from Supabase
      invalidateMembersCache();
      const freshMembers = await dbFetchAllMembers(true);

      setSuccessMsg(`🎉 Successfully pulled Members Directory from Google Sheet: Added ${res.added} new member(s) and updated ${res.updated} member(s) for ${effectiveStore}! Total active directory: ${freshMembers.length} members.`);
      if (onMembersImported) {
        onMembersImported(freshMembers.length > 0 ? freshMembers : pulledMembers);
      }
    } catch (err: any) {
      console.error('Failed to pull members:', err);
      setErrorMsg(err.message || 'Failed to pull members from Google Sheet.');
    } finally {
      setIsPullingMembers(false);
    }
  };

  // 1-Click Clear / Delete All Local & Cloud Data to Zero ($0.00 clean slate)
  const handleWipeDatabaseToZero = async () => {
    setIsWipingDatabase(true);
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      await dbClearAllDataToZero(effectiveStore);
      setShowWipeZeroModal(false);
      setSuccessMsg(`🧹 Clean Slate Complete: All transactions, sales, check-ins, expenses, and members for ${effectiveStore} have been deleted and reset to zero ($0.00)! Your Google Sheet remains safely preserved in your Google Drive.`);
    } catch (err: any) {
      console.error('Failed to clear database to zero:', err);
      setErrorMsg(err.message || 'Failed to clear database to zero.');
    } finally {
      setIsWipingDatabase(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header Banner with Store Context */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-slate-900 border border-slate-800 p-5 rounded-2xl">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <div className="p-2 bg-emerald-500/10 border border-emerald-500/30 rounded-xl">
              <FileSpreadsheet className="w-6 h-6 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg font-bold text-white flex items-center gap-2">
                  Google Sheets Two-Way Sync & Importer
                </h2>
                <span className="text-[10px] px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-semibold border border-emerald-500/30 flex items-center gap-1">
                  Terminal Store: {effectiveStore}
                </span>
                {isMobile && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 font-semibold border border-sky-500/30 flex items-center gap-1">
                    <Smartphone className="w-3 h-3 text-sky-400" />
                    {isApple ? 'iOS Safari Mode' : 'Mobile Mode'}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400">
                Push live gym transactions, members, and attendance, or pull historical records directly into your terminal.
              </p>
            </div>
          </div>
        </div>

        {/* User Account / Auth pill */}
        <div className="flex items-center gap-3">
          {user ? (
            <div className="flex items-center gap-2 bg-slate-950 border border-slate-800 px-3 py-1.5 rounded-xl text-xs">
              <div className="w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-300 font-bold flex items-center justify-center text-[10px] uppercase">
                {user.email?.[0] || 'G'}
              </div>
              <div className="flex flex-col text-left">
                <span className="text-white font-medium text-[11px] truncate max-w-[120px]">{user.displayName || user.email}</span>
                <span className="text-[9px] text-emerald-400 font-mono">Google Connected</span>
              </div>
              <button
                onClick={handleSignOut}
                className="ml-2 text-slate-400 hover:text-rose-400 transition cursor-pointer text-[10px]"
                title="Disconnect Google Account"
              >
                Sign Out
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={handleSignIn}
                disabled={isSigningIn}
                className="px-3.5 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs flex items-center gap-1.5 transition shadow cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {isSigningIn ? 'Connecting...' : 'Sign in with Google'}
              </button>
              {isMobile && (
                <button
                  onClick={handleMobileRedirectSignIn}
                  disabled={isSigningIn}
                  className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-sky-300 border border-sky-500/30 font-bold rounded-xl text-xs flex items-center gap-1.5 transition cursor-pointer"
                  title="Use full page redirect if popup is blocked on mobile"
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  Mobile Redirect
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Error & Success Messages */}
      {errorMsg && (
        <div className="space-y-3">
          <div className="p-4 bg-rose-950/40 border border-rose-500/50 rounded-xl text-rose-200 text-xs flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <span className="font-semibold">{errorMsg}</span>
              {(errorMsg.includes('authorized') || errorMsg.includes('domain') || errorMsg.includes('popup') || errorMsg.includes('iOS') || errorMsg.includes('Android')) && (
                <p className="text-[11px] text-rose-300/90 mt-1">
                  💡 <strong>Mobile Quick Tip:</strong> On iOS Safari / Android Chrome, popups may be blocked. You can connect instantly without logging in by simply pasting your Google Sheet URL in the <strong>"Link Custom Google Sheet"</strong> box below!
                </p>
              )}
            </div>
          </div>

          {(errorMsg.includes('authorized') || errorMsg.includes('domain') || errorMsg.includes('invalid')) && (
            <div className="p-4 bg-slate-900 border border-amber-500/40 rounded-xl space-y-3 text-xs">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <span className="font-bold text-amber-300 flex items-center gap-1.5">
                  <Globe className="w-4 h-4 text-amber-400" /> Google OAuth Authorized Origin Notice:
                </span>
                <button
                  type="button"
                  onClick={handleCopyDomain}
                  className="px-2.5 py-1 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-300 rounded-lg font-mono text-[11px] flex items-center gap-1.5 transition cursor-pointer"
                >
                  {copiedDomain ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedDomain ? 'Copied!' : `Copy: ${currentHost || 'domain'}`}
                </button>
              </div>

              <p className="text-slate-300 text-[11px] leading-relaxed">
                If using custom domain hosting, add <code className="bg-slate-950 px-1.5 py-0.5 rounded text-amber-300 font-mono font-bold">{currentHost || 'your domain'}</code> to Google Cloud OAuth Authorized JavaScript Origins. Alternatively, use the <strong>Direct Sheet Link</strong> method below which works on all devices without domain restrictions.
              </p>
            </div>
          )}
        </div>
      )}

      {successMsg && (
        <div className="p-4 bg-emerald-950/40 border border-emerald-500/50 rounded-xl text-emerald-200 text-xs flex items-center gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Main Connection Status Card when spreadsheet is not connected */}
      {!spreadsheet && (
        <div className="p-6 bg-slate-900 border border-slate-800 rounded-2xl space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 flex items-center justify-center shrink-0">
                <ShieldCheck className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-white">Connect Google Sheet for {effectiveStore}</h3>
                <p className="text-xs text-slate-400">
                  Connect your Google account or paste a direct sheet link to sync live gym transactions.
                </p>
              </div>
            </div>
            {isMobile && (
              <span className="text-[10px] px-2.5 py-1 rounded-full bg-sky-500/20 text-sky-300 font-semibold border border-sky-500/30 flex items-center gap-1 shrink-0">
                <Smartphone className="w-3 h-3 text-sky-400" />
                {isApple ? 'iPad/iOS Mode' : 'Mobile Mode'}
              </span>
            )}
          </div>

          {/* Connection Method Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-left">
            {/* Option 1: Google Account Sign-In */}
            <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl flex flex-col justify-between space-y-3">
              <div className="space-y-1">
                <span className="text-xs font-bold text-white flex items-center gap-1.5">
                  <Sparkles className="w-4 h-4 text-emerald-400" /> Option 1: Google Account Sign-In
                </span>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Automatically creates or connects dedicated spreadsheets directly in your Google Drive.
                </p>
              </div>

              <div className="space-y-2 pt-2">
                <button
                  type="button"
                  onClick={handleSignIn}
                  disabled={isSigningIn}
                  className="w-full py-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-lg text-xs transition shadow flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Sparkles className="w-4 h-4" />
                  {isSigningIn ? 'Signing in...' : 'Sign in with Google'}
                </button>

                <button
                  type="button"
                  onClick={handleMobileRedirectSignIn}
                  disabled={isSigningIn}
                  className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-sky-300 border border-sky-500/30 font-semibold rounded-lg text-[11px] flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Smartphone className="w-3.5 h-3.5 text-sky-400" />
                  Mobile Redirect Mode (iOS/Android/iPad)
                </button>
              </div>
            </div>

            {/* Option 2: Direct Google Sheet URL Link (No login required) */}
            <form onSubmit={handleLinkCustomSheet} className="p-4 bg-slate-950 border border-slate-800 rounded-xl flex flex-col justify-between space-y-3">
              <div className="space-y-1">
                <span className="text-xs font-bold text-white flex items-center gap-1.5">
                  <Link2 className="w-4 h-4 text-sky-400" /> Option 2: Direct Sheet Link / ID
                </span>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Paste your Google Spreadsheet link. Works 100% on iOS, iPad, Android, and tablets without login.
                </p>
              </div>

              <div className="space-y-2 pt-2">
                <input
                  type="text"
                  placeholder="Paste Google Sheet URL or ID..."
                  value={customSheetInput}
                  onChange={(e) => setCustomSheetInput(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
                />
                <button
                  type="submit"
                  disabled={isSavingCustomSheet || !customSheetInput.trim()}
                  className="w-full py-2 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs flex items-center justify-center gap-1.5 transition cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  {isSavingCustomSheet ? 'Connecting...' : `Connect Sheet to ${effectiveStore}`}
                </button>
              </div>
            </form>
          </div>

          {/* iOS / Android Connection Guidance helper */}
          <div className="border-t border-slate-800 pt-3 text-left">
            <button
              type="button"
              onClick={() => setShowMobileTips(!showMobileTips)}
              className="text-xs text-slate-400 hover:text-slate-200 flex items-center gap-1.5 transition cursor-pointer"
            >
              <HelpCircle className="w-3.5 h-3.5 text-sky-400" />
              {showMobileTips ? 'Hide mobile connection tips' : 'Need help connecting on iPhone, iPad, or Android?'}
            </button>

            {showMobileTips && (
              <div className="mt-3 p-3.5 bg-slate-950 border border-slate-800 rounded-xl text-xs space-y-2 animate-in fade-in">
                <p className="font-semibold text-slate-200">📱 Mobile & Tablet Connection Guide:</p>
                <ol className="list-decimal list-inside space-y-1 text-slate-400 text-[11px] leading-relaxed">
                  <li><strong>Fastest Method:</strong> In Google Sheets, tap <em>Share & export &gt; Manage access &gt; Anyone with the link can view</em>, copy the link, and paste it in <strong>Option 2: Direct Sheet Link</strong> above.</li>
                  <li><strong>Google Sign-In:</strong> If Safari or Chrome blocks popups on iPad/iPhone, tap <strong>Mobile Redirect Mode</strong> above to open the full-screen Google authorization page.</li>
                  <li><strong>Multi-Device:</strong> Once connected, your store's spreadsheet is stored in the database and automatically accessible by staff across all phones and tablets!</li>
                </ol>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Main Database Sync Grid & Table Views */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left Column: Target info & Quick stats & Two-way import center */}
        <div className="lg:col-span-2 space-y-6">
          {/* Spreadsheet Target Info */}
          <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <FileSpreadsheet className="w-4 h-4 text-emerald-400" /> Active Spreadsheet for {effectiveStore}
                </h3>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-800 text-emerald-400 border border-emerald-500/30">
                  Store-Specific
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowConfigOptions(!showConfigOptions)}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-xs rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Settings2 className="w-3.5 h-3.5 text-slate-400" />
                  {showConfigOptions ? 'Hide Sheet Settings' : 'Sheet Settings / Link Custom'}
                </button>
                {spreadsheet && (
                  <a
                    href={spreadsheet.spreadsheetUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 hover:text-emerald-300 font-bold text-xs rounded-lg flex items-center gap-1.5 transition-colors"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> Open in Google Sheets
                  </a>
                )}
              </div>
            </div>

            {/* Collapsible Store Spreadsheet Settings / Custom Link */}
              {showConfigOptions && (
                <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl space-y-4 text-xs animate-in fade-in">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                    <span className="font-bold text-slate-200 flex items-center gap-1.5">
                      <Settings2 className="w-4 h-4 text-emerald-400" /> Store Spreadsheet Configuration ({effectiveStore})
                    </span>
                    <span className="text-[11px] text-slate-400">Terminal isolation control</span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {/* Option 1: Create a brand new dedicated sheet */}
                    <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-2 flex flex-col justify-between">
                      <div className="space-y-1">
                        <p className="font-bold text-white flex items-center gap-1.5">
                          <PlusCircle className="w-4 h-4 text-emerald-400" /> Create New Dedicated Sheet
                        </p>
                        <p className="text-[11px] text-slate-400">
                          Generates a brand new sheet named <strong className="text-slate-300">"{effectiveStore} - Management & Sales Log"</strong> in your Google Drive.
                        </p>
                      </div>
                      <button
                        onClick={handleCreateDedicatedStoreSheet}
                        disabled={isCreatingNewSheet}
                        className="mt-2 w-full py-2 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                      >
                        <PlusCircle className={`w-3.5 h-3.5 ${isCreatingNewSheet ? 'animate-spin' : ''}`} />
                        {isCreatingNewSheet ? 'Creating Sheet...' : `Create Dedicated Sheet for ${effectiveStore}`}
                      </button>
                    </div>

                    {/* Option 2: Link an existing custom sheet */}
                    <form onSubmit={handleLinkCustomSheet} className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-2">
                      <div className="space-y-1">
                        <p className="font-bold text-white flex items-center gap-1.5">
                          <Link2 className="w-4 h-4 text-sky-400" /> Link Custom Google Sheet
                        </p>
                        <p className="text-[11px] text-slate-400">
                          Paste your existing Google Sheet URL or Sheet ID to assign specifically to {effectiveStore}.
                        </p>
                      </div>
                      <div className="flex gap-2 mt-2">
                        <input
                          type="text"
                          placeholder="Paste Sheet URL or ID..."
                          value={customSheetInput}
                          onChange={(e) => setCustomSheetInput(e.target.value)}
                          className="flex-1 bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-sky-500"
                        />
                        <button
                          type="submit"
                          disabled={isSavingCustomSheet || !customSheetInput.trim()}
                          className="px-3 py-1.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white font-bold rounded-lg text-xs flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" /> Link
                        </button>
                      </div>
                    </form>
                  </div>

                  {spreadsheet && (
                    <div className="pt-2 border-t border-slate-800 flex items-center justify-between text-[11px]">
                      <span className="text-slate-400">Current Sheet ID: <code className="text-slate-300">{spreadsheet.spreadsheetId}</code></span>
                      <button
                        onClick={handleUnlinkStoreSheet}
                        className="text-rose-400 hover:text-rose-300 font-bold flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <Unlink className="w-3.5 h-3.5" /> Disconnect / Reset Link
                      </button>
                    </div>
                  )}
                </div>
              )}

              {isLoadingSpreadsheet ? (
                <div className="p-6 bg-slate-950 rounded-xl text-center text-xs text-slate-400 flex items-center justify-center gap-2">
                  <RefreshCw className="w-4 h-4 text-emerald-400 animate-spin" /> Fetching {effectiveStore}'s spreadsheet from Google Drive...
                </div>
              ) : spreadsheet ? (
                <div className="bg-slate-950 border border-slate-800/80 p-4 rounded-xl space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold">
                          🏬 {effectiveStore}
                        </span>
                        <p className="text-xs text-slate-400">Connected Sheet Name</p>
                      </div>
                      <p className="text-sm font-bold text-white mt-1">{spreadsheet.title}</p>
                    </div>
                    <span className="px-2.5 py-1 bg-emerald-950 text-emerald-300 border border-emerald-500/30 text-[11px] font-bold rounded-lg flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-emerald-400" /> Active & Synced
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3 text-xs pt-1">
                    <div>
                      <span className="text-slate-400 block text-[11px]">Synced Tabs</span>
                      <span className="font-semibold text-slate-200">Daily Summary, Monthly Summary, Sales Log, Check-In Log, Members Directory, Expenses Log</span>
                    </div>
                    <div>
                      <span className="text-slate-400 block text-[11px]">Last Sync Status ({effectiveStore})</span>
                      <span className="font-semibold text-emerald-400">
                        {lastSynced ? `Synced at ${lastSynced}` : 'Never synced'}
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-4 bg-slate-950 border border-slate-800 rounded-xl text-xs text-amber-300">
                  No active spreadsheet found for {effectiveStore}. Click "Push Data to Google Sheets" to generate a dedicated spreadsheet in your Google Drive.
                </div>
              )}

              {/* PRIMARY ACTION BUTTONS: PUSH & 1-CLICK PULL ALL */}
              <div className="pt-3 border-t border-slate-800/80 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-3">
                    {/* Push Button */}
                    <button
                      onClick={handleTriggerSync}
                      disabled={isSyncing || !spreadsheet}
                      className="px-5 py-2.5 bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-bold rounded-xl text-xs flex items-center gap-2 transition-all shadow-md shadow-emerald-950/40 cursor-pointer"
                    >
                      <RefreshCw className={`w-4 h-4 ${isSyncing ? 'animate-spin' : ''}`} />
                      {isSyncing ? `Pushing ${effectiveStore} Data...` : `📤 Push All Data to Google Sheets`}
                    </button>

                    {/* Master 1-Click Pull Button */}
                    <button
                      onClick={handlePullAllLogs}
                      disabled={isPullingAll || !spreadsheet}
                      className="px-5 py-2.5 bg-gradient-to-r from-sky-500 to-indigo-600 hover:from-sky-400 hover:to-indigo-500 disabled:opacity-50 text-white font-bold rounded-xl text-xs flex items-center gap-2 transition-all shadow-md shadow-sky-950/40 cursor-pointer"
                    >
                      <ArrowDownToLine className={`w-4 h-4 ${isPullingAll ? 'animate-bounce' : ''}`} />
                      {isPullingAll ? 'Importing All Logs from Sheet...' : `📥 Pull All Previous Data (Sales, Expenses, Check-Ins, Members)`}
                    </button>
                  </div>

                  <p className="text-[11px] text-slate-400">
                    🔒 Real-time Supabase PostgreSQL synchronization
                  </p>
                </div>

                {/* Individual Tab Granular Pull Buttons */}
                <div className="bg-slate-950/60 p-3 rounded-xl border border-slate-800 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-slate-400 font-semibold text-[11px] mr-1 flex items-center gap-1">
                    <Layers className="w-3.5 h-3.5 text-slate-400" /> Pull Individual Log:
                  </span>
                  <button
                    onClick={handlePullSales}
                    disabled={isPullingSales || !spreadsheet}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-emerald-300 font-semibold rounded-lg text-[11px] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <DollarSign className="w-3 h-3 text-emerald-400" />
                    {isPullingSales ? 'Pulling...' : '📥 Pull Sales Log'}
                  </button>
                  <button
                    onClick={handlePullExpenses}
                    disabled={isPullingExpenses || !spreadsheet}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-rose-300 font-semibold rounded-lg text-[11px] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <DollarSign className="w-3 h-3 text-rose-400" />
                    {isPullingExpenses ? 'Pulling...' : '📥 Pull Expenses Log'}
                  </button>
                  <button
                    onClick={handlePullAttendance}
                    disabled={isPullingAttendance || !spreadsheet}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-sky-300 font-semibold rounded-lg text-[11px] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Calendar className="w-3 h-3 text-sky-400" />
                    {isPullingAttendance ? 'Pulling...' : '📥 Pull Check-In Log'}
                  </button>
                  <button
                    onClick={handlePullMembers}
                    disabled={isPullingMembers || !spreadsheet}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-purple-300 font-semibold rounded-lg text-[11px] flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Users className="w-3 h-3 text-purple-400" />
                    {isPullingMembers ? 'Pulling...' : '📥 Pull Members Directory'}
                  </button>

                  <div className="h-4 w-px bg-slate-800 hidden sm:block mx-1" />

                  {/* Clean Slate / Delete Terminal Changes button */}
                  <button
                    onClick={() => setShowWipeZeroModal(true)}
                    disabled={isWipingDatabase}
                    className="px-3 py-1.5 bg-rose-950/60 hover:bg-rose-900/80 border border-rose-800/60 text-rose-300 font-semibold rounded-lg text-[11px] flex items-center gap-1.5 transition cursor-pointer ml-auto"
                    title="Delete and wipe all changes made on this terminal back to zero"
                  >
                    <Trash2 className="w-3 h-3 text-rose-400" />
                    {isWipingDatabase ? 'Clearing Data...' : '🗑️ Delete Terminal Changes (Reset to $0.00)'}
                  </button>
                </div>
              </div>
            </div>

            {/* Sync Content Payload Stats */}
            <div className="bg-slate-900 border border-slate-800 p-5 rounded-2xl space-y-3">
              <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <ClipboardList className="w-4 h-4 text-emerald-400" /> Full Terminal Data Records ({effectiveStore})
                </h3>
                <span className="text-[10px] text-emerald-400 bg-emerald-950/60 border border-emerald-500/30 px-2 py-0.5 rounded font-mono">
                  All-Time Sync Enabled
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-xl space-y-1">
                  <span className="text-slate-400 flex items-center gap-1 text-[11px]">
                    <DollarSign className="w-3.5 h-3.5 text-emerald-400" /> Total Sales Records
                  </span>
                  <p className="text-base font-bold text-white">
                    {dashboardData.store?.sales?.length || dashboardData.todaySales.length}
                    <span className="text-[10px] text-slate-400 font-normal ml-1.5">
                      ({dashboardData.todaySales.length} today)
                    </span>
                  </p>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-xl space-y-1">
                  <span className="text-slate-400 flex items-center gap-1 text-[11px]">
                    <Calendar className="w-3.5 h-3.5 text-sky-400" /> Total Check-In Visits
                  </span>
                  <p className="text-base font-bold text-white">
                    {dashboardData.store?.attendance?.length || dashboardData.todayAttendance.length}
                    <span className="text-[10px] text-slate-400 font-normal ml-1.5">
                      ({dashboardData.todayAttendance.length} today)
                    </span>
                  </p>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-xl space-y-1">
                  <span className="text-slate-400 flex items-center gap-1 text-[11px]">
                    <Users className="w-3.5 h-3.5 text-purple-400" /> Total Members
                  </span>
                  <p className="text-base font-bold text-white">
                    {dashboardData.store?.members?.length || dashboardData.members.length}
                    <span className="text-[10px] text-slate-400 font-normal ml-1.5">
                      (directory)
                    </span>
                  </p>
                </div>

                <div className="p-3 bg-slate-950 border border-slate-800/80 rounded-xl space-y-1">
                  <span className="text-slate-400 flex items-center gap-1 text-[11px]">
                    <DollarSign className="w-3.5 h-3.5 text-rose-400" /> Total Expenses
                  </span>
                  <p className="text-base font-bold text-white">
                    {dashboardData.store?.expenses?.length || dashboardData.todayExpenses.length}
                    <span className="text-[10px] text-slate-400 font-normal ml-1.5">
                      ({dashboardData.todayExpenses.length} today)
                    </span>
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Right Column: Live Daily Summary Report Preview */}
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-3">
            <div className="flex items-center justify-between border-b border-slate-800 pb-2">
              <h3 className="text-xs font-bold text-white flex items-center gap-2">
                <Eye className="w-4 h-4 text-emerald-400" /> Daily Summary Report ({effectiveStore})
              </h3>
              <span className="text-[10px] text-emerald-400 font-mono bg-emerald-950/60 border border-emerald-600/30 px-2 py-0.5 rounded">
                Live Preview
              </span>
            </div>

            {/* Google Sheets Style Rendered Table */}
            <div className="border border-slate-700/80 rounded-xl overflow-hidden text-xs bg-slate-950 shadow-inner font-sans">
              {/* Header: REPORT FOR ... */}
              <div className="bg-slate-950 border-b border-slate-800 p-2.5 text-center font-bold text-white tracking-wide text-xs">
                {summaryMetrics.headerTitle}
              </div>

              {/* Counts */}
              <div className="divide-y divide-slate-800/60 bg-slate-900/40">
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>New Membership Sign-ups</span>
                  <span className="font-semibold text-white">{summaryMetrics.newMembershipCount}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Walk-In Entries</span>
                  <span className="font-semibold text-white">{summaryMetrics.walkInCount}</span>
                </div>
              </div>

              {/* INCOME BANNER */}
              <div className="bg-emerald-600 px-3 py-1.5 text-center font-bold text-white text-[11px] tracking-wider">
                --- INCOME (PAYMENT IN) ---
              </div>

              {/* Income Rows */}
              <div className="divide-y divide-slate-800/60 bg-slate-900/40">
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Cash In</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.cashIn)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Baiduri In</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.baiduriIn)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Bibd In</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.bibdIn)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Coupon In</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.couponIn)}</span>
                </div>
                <div className="flex justify-between px-3 py-2 bg-emerald-950/60 text-emerald-400 font-bold border-t border-emerald-800/40">
                  <span>TOTAL INCOME IN</span>
                  <span className="font-mono">{fmtCurrency(summaryMetrics.totalIncomeIn)}</span>
                </div>
              </div>

              {/* EXPENSES BANNER */}
              <div className="bg-rose-600 px-3 py-1.5 text-center font-bold text-white text-[11px] tracking-wider">
                --- EXPENSES (PAYMENT OUT) ---
              </div>

              {/* Expenses Rows */}
              <div className="divide-y divide-slate-800/60 bg-slate-900/40">
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Cash Out</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.cashOut)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Baiduri Out</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.baiduriOut)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Bibd Out</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.bibdOut)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 text-slate-300">
                  <span>Coupon Out</span>
                  <span className="font-mono text-slate-200">{fmtCurrency(summaryMetrics.couponOut)}</span>
                </div>
                <div className="flex justify-between px-3 py-2 bg-rose-950/60 text-rose-400 font-bold border-t border-rose-800/40">
                  <span>TOTAL EXPENSES OUT</span>
                  <span className="font-mono">{fmtCurrency(summaryMetrics.totalExpensesOut)}</span>
                </div>
              </div>

              {/* SUMMARY BANNER */}
              <div className="bg-slate-950 px-3 py-1.5 text-center font-bold text-white text-[11px] tracking-wider border-t border-slate-800">
                --- SUMMARY ---
              </div>

              {/* Summary Rows */}
              <div className="divide-y divide-slate-800/60 bg-slate-900/40">
                <div className="flex justify-between px-3 py-1.5 font-bold text-sky-400">
                  <span>NET CASH BALANCE (Drawer Cash)</span>
                  <span className="font-mono">{fmtCurrency(summaryMetrics.netCash)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 font-bold text-cyan-400">
                  <span>NET BAIDURI BALANCE</span>
                  <span className="font-mono">{fmtCurrency(summaryMetrics.netBaiduri)}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5 font-bold text-purple-400">
                  <span>NET BIBD BALANCE</span>
                  <span className="font-mono">{fmtCurrency(summaryMetrics.netBibd)}</span>
                </div>
                <div className="flex justify-between px-3 py-2 font-bold bg-amber-500/20 text-amber-300 border-t border-amber-500/40 shadow-inner">
                  <span className="flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
                    NET DAILY BALANCE (All Methods)
                  </span>
                  <span className="font-mono text-amber-200">{fmtCurrency(summaryMetrics.netDaily)}</span>
                </div>
              </div>
            </div>

            <p className="text-[10px] text-slate-500 text-center">
              Synced to Google Sheets tab "Daily Summary" with newest reports at row 1.
            </p>
          </div>
        </div>

      {/* Confirmation Modal prior to data mutation */}
      {showConfirmModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 max-w-md w-full space-y-4 shadow-2xl animate-in fade-in zoom-in-95">
            <div className="flex items-center gap-3">
              <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-400">
                <FileSpreadsheet className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Confirm Google Sheets Sync</h3>
                <p className="text-xs text-slate-400">Terminal: {effectiveStore}</p>
              </div>
            </div>

            <div className="text-xs text-slate-300 leading-relaxed bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2">
              <p>
                This will push <strong>all past & current history</strong> for <strong>{effectiveStore}</strong> to your dedicated Google Spreadsheet (<strong>{spreadsheet?.title}</strong>):
              </p>
              <ul className="list-disc list-inside space-y-1 text-slate-300 text-[11px]">
                <li><strong>Daily Summary:</strong> Complete executive daily reports for all recorded dates (latest on top).</li>
                <li><strong>Monthly Summary:</strong> Today, current month, all-time totals, and historical monthly breakdown.</li>
                <li><strong>Sales Log:</strong> All {dashboardData.store?.sales?.length || dashboardData.todaySales.length} historical sales records.</li>
                <li><strong>Check-In Log:</strong> All {dashboardData.store?.attendance?.length || dashboardData.todayAttendance.length} historical check-ins.</li>
                <li><strong>Members Directory:</strong> All {dashboardData.store?.members?.length || dashboardData.members.length} registered members.</li>
                <li><strong>Expenses Log:</strong> All {dashboardData.store?.expenses?.length || dashboardData.todayExpenses.length} historical expenses.</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                onClick={() => setShowConfirmModal(false)}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold rounded-xl text-xs transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={executeSync}
                className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs flex items-center gap-1.5 transition-colors shadow-md shadow-emerald-950/40 cursor-pointer"
              >
                <CheckCircle2 className="w-4 h-4" /> Push All History to Google Sheets
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clean Slate / Delete Terminal Changes Confirmation Modal */}
      {showWipeZeroModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-rose-500/40 rounded-2xl p-6 max-w-md w-full space-y-4 shadow-2xl animate-in fade-in zoom-in-95 text-slate-100">
            <div className="flex items-center gap-3">
              <div className="p-3 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-400 shrink-0">
                <Trash2 className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Delete All Terminal Changes</h3>
                <p className="text-xs text-rose-300 font-semibold">Clean Slate for {effectiveStore}</p>
              </div>
            </div>

            <div className="text-xs text-slate-300 leading-relaxed bg-slate-950 p-3.5 rounded-xl border border-slate-800 space-y-2">
              <p className="text-rose-200 font-medium">
                Are you sure you want to delete and reset all changes on this POS terminal back to zero?
              </p>
              <ul className="list-disc list-inside space-y-1 text-slate-400 text-[11px]">
                <li>Wipes all local &amp; Supabase database records for <strong>{effectiveStore}</strong> (Sales, Check-Ins, Expenses, Shifts).</li>
                <li>Counters & balances reset completely to <strong>$0.00</strong>.</li>
                <li><strong>Note:</strong> Your remote Google Sheet spreadsheet (in Google Drive) will NOT be deleted. You can re-pull anytime!</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => setShowWipeZeroModal(false)}
                disabled={isWipingDatabase}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold rounded-xl text-xs transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleWipeDatabaseToZero}
                disabled={isWipingDatabase}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold rounded-xl text-xs flex items-center gap-1.5 transition-colors shadow-lg shadow-rose-950/50 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
                {isWipingDatabase ? 'Deleting & Resetting...' : 'Yes, Delete All & Reset to Zero ($0.00)'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

