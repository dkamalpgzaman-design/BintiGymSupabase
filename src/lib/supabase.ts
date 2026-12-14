import { createClient, SupabaseClient } from '@supabase/supabase-js';

export interface TerminalAuthSession {
  token: string;
  expiresAt: number;
  businessId: string;
  organizationId: string;
  businessName: string;
  storeSlug: string;
}

const env =
  typeof import.meta !== 'undefined' && (import.meta as any).env
    ? ((import.meta as any).env as Record<string, string | undefined>)
    : ({} as Record<string, string | undefined>);

export const SUPABASE_URL = (env.VITE_SUPABASE_URL || '').trim();
export const SUPABASE_ANON_KEY = (env.VITE_SUPABASE_ANON_KEY || '').trim();

export function isSupabaseConfigured(): boolean {
  return Boolean(
    SUPABASE_URL &&
      SUPABASE_ANON_KEY &&
      /^https?:\/\//i.test(SUPABASE_URL) &&
      !SUPABASE_URL.includes('YOUR_SUPABASE')
  );
}

// Held strictly in JS memory (never written to localStorage or sessionStorage)
let activeTerminalSession: TerminalAuthSession | null = null;
let supabaseClientInstance: SupabaseClient | null = null;

export function getTerminalAuthSession(): TerminalAuthSession | null {
  if (!activeTerminalSession) return null;
  if (Date.now() >= activeTerminalSession.expiresAt - 30_000) {
    activeTerminalSession = null;
    return null;
  }
  return activeTerminalSession;
}

export function setTerminalAuthSession(session: TerminalAuthSession | null): void {
  activeTerminalSession = session;
  if (supabaseClientInstance && session?.token) {
    try {
      supabaseClientInstance.realtime.setAuth(session.token);
    } catch {}
  }
}

export function clearTerminalAuthSession(): void {
  activeTerminalSession = null;
  if (supabaseClientInstance) {
    try {
      supabaseClientInstance.realtime.setAuth(SUPABASE_ANON_KEY);
    } catch {}
  }
}

export function getSupabaseClient(): SupabaseClient | null {
  if (!isSupabaseConfigured()) return null;
  if (supabaseClientInstance) return supabaseClientInstance;

  supabaseClientInstance = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    realtime: {
      params: {
        eventsPerSecond: 5,
      },
    },
    global: {
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers || {});
        const session = getTerminalAuthSession();
        // Inject the scoped in-memory terminal JWT for PostgREST / RPC requests
        // unless the caller already supplied an explicit Authorization header or is calling terminal-auth
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const isAuthFunction = urlStr.includes('/functions/v1/terminal-auth');
        if (session?.token && !isAuthFunction) {
          headers.set('Authorization', `Bearer ${session.token}`);
        }
        return fetch(input, { ...init, headers });
      },
    },
  });

  return supabaseClientInstance;
}
