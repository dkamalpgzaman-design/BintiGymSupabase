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
  if (supabaseClientInstance) {
    try {
      // Refresh both manual token and callback-based Realtime auth immediately
      if (session?.token) {
        supabaseClientInstance.realtime.setAuth(session.token);
      } else {
        supabaseClientInstance.realtime.setAuth();
      }
    } catch {}
  }
}

export function clearTerminalAuthSession(): void {
  activeTerminalSession = null;
  if (supabaseClientInstance) {
    try {
      supabaseClientInstance.realtime.setAuth();
    } catch {}
  }
}

export function getSupabaseClient(): SupabaseClient | null {
  if (!isSupabaseConfigured()) return null;
  if (supabaseClientInstance) return supabaseClientInstance;

  supabaseClientInstance = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    // Provides scoped terminal JWT automatically to PostgREST, RPCs, Edge Functions,
    // AND Realtime WebSocket joins + 25s heartbeats (falls back to anon key when null).
    accessToken: async () => getTerminalAuthSession()?.token ?? null,
    realtime: {
      params: {
        eventsPerSecond: 10,
      },
    },
    global: {
      fetch: async (input, init) => {
        const urlStr =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (urlStr.includes('/functions/v1/terminal-auth')) {
          const headers = new Headers(init?.headers || {});
          headers.set('apikey', SUPABASE_ANON_KEY);
          headers.set('Authorization', `Bearer ${SUPABASE_ANON_KEY}`);
          return fetch(input, { ...init, headers });
        }
        return fetch(input, init);
      },
    },
  });

  return supabaseClientInstance;
}
