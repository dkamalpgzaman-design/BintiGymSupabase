// Google Workspace OAuth via Google Identity Services (GIS) — Firebase-free implementation.
// Access tokens are kept strictly in JS memory (not persisted to localStorage or the database).

export interface GoogleAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

export type AuthUser = GoogleAuthUser;

const env =
  typeof import.meta !== 'undefined' && (import.meta as any).env
    ? ((import.meta as any).env as Record<string, string | undefined>)
    : ({} as Record<string, string | undefined>);

const OAUTH_CLIENT_ID = (env.VITE_GOOGLE_CLIENT_ID || '').trim();

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.file',
  'openid',
  'email',
  'profile',
].join(' ');

// Ephemeral in-memory OAuth state (never stored in localStorage)
let cachedAccessToken: string | null = null;
let cachedUser: AuthUser | null = null;

const authListeners: Array<{
  onSuccess?: (user: AuthUser, token: string) => void;
  onFailure?: () => void;
}> = [];

export function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isTouchMac =
    /Macintosh/i.test(ua) && (navigator.maxTouchPoints > 1 || (navigator as any).msMaxTouchPoints > 1);
  return /iPhone|iPad|iPod|Android|webOS|BlackBerry|IEMobile|Opera Mini/i.test(ua) || isTouchMac;
}

export function isIOS(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isTouchMac =
    /Macintosh/i.test(ua) && (navigator.maxTouchPoints > 1 || (navigator as any).msMaxTouchPoints > 1);
  return /iPhone|iPad|iPod/i.test(ua) || isTouchMac;
}

let gisLoadedPromise: Promise<void> | null = null;
let gisTokenClient: any = null;
let pendingGisPromise: {
  resolve: (val: { user: GoogleAuthUser; accessToken: string }) => void;
  reject: (err: any) => void;
} | null = null;

export function initGisClient(): void {
  if (typeof window === 'undefined') return;
  const google = (window as any).google;
  if (!google?.accounts?.oauth2 || !OAUTH_CLIENT_ID) return;

  try {
    gisTokenClient = google.accounts.oauth2.initTokenClient({
      client_id: OAUTH_CLIENT_ID,
      scope: SCOPES,
      callback: async (tokenResponse: any) => {
        if (!pendingGisPromise) return;
        const { resolve, reject } = pendingGisPromise;
        pendingGisPromise = null;

        if (tokenResponse.error) {
          reject(new Error(tokenResponse.error_description || tokenResponse.error || 'Google sign-in authorization failed.'));
          return;
        }

        if (!tokenResponse.access_token) {
          reject(new Error('No access token returned from Google.'));
          return;
        }

        try {
          const accessToken = tokenResponse.access_token;
          const user = await fetchGoogleUserProfile(accessToken);
          notifyAuthSuccess(user, accessToken);
          resolve({ user, accessToken });
        } catch (e: any) {
          reject(e);
        }
      },
      error_callback: (err: any) => {
        if (!pendingGisPromise) return;
        const { reject } = pendingGisPromise;
        pendingGisPromise = null;
        reject(
          new Error(
            err.message ||
              'Google Sign-In popup was closed or blocked. On iPad, check Safari popup settings or use the Direct Sheet Link option.'
          )
        );
      },
    });
  } catch (e) {
    console.warn('Failed to init GIS token client:', e);
  }
}

function ensureGisLoaded(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  if ((window as any).google?.accounts?.oauth2) {
    initGisClient();
    return Promise.resolve();
  }
  if (gisLoadedPromise) return gisLoadedPromise;

  gisLoadedPromise = new Promise((resolve, reject) => {
    const existingScript = document.getElementById('google-identity-services-script');
    if (existingScript) {
      if ((window as any).google?.accounts?.oauth2) {
        initGisClient();
        resolve();
      } else {
        existingScript.addEventListener('load', () => {
          initGisClient();
          resolve();
        });
        existingScript.addEventListener('error', () => reject(new Error('Failed to load Google Identity Services')));
      }
      return;
    }

    const script = document.createElement('script');
    script.id = 'google-identity-services-script';
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => {
      initGisClient();
      resolve();
    };
    script.onerror = () => reject(new Error('Failed to load Google Identity Services'));
    document.head.appendChild(script);
  });

  return gisLoadedPromise;
}

if (typeof window !== 'undefined' && OAUTH_CLIENT_ID) {
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    ensureGisLoaded().catch(() => {});
  } else {
    window.addEventListener('DOMContentLoaded', () => {
      ensureGisLoaded().catch(() => {});
    });
  }
}

export async function fetchGoogleUserProfile(accessToken: string): Promise<GoogleAuthUser> {
  try {
    const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const data = await res.json();
      return {
        uid: data.sub || data.email || 'google-user',
        email: data.email || null,
        displayName: data.name || data.email || 'Google User',
        photoURL: data.picture || null,
      };
    }
  } catch (err) {
    console.warn('Could not fetch userinfo profile:', err);
  }

  return {
    uid: 'google-workspace-user',
    email: 'connected-account@google.com',
    displayName: 'Google Workspace Account',
    photoURL: null,
  };
}

export function requestGisTokenDirect(): Promise<{ user: GoogleAuthUser; accessToken: string }> {
  return new Promise((resolve, reject) => {
    if (!OAUTH_CLIENT_ID) {
      reject(
        new Error(
          'VITE_GOOGLE_CLIENT_ID is not configured. Add your Google OAuth Client ID or use Option 2: Direct Sheet Link / Apps Script Webhook.'
        )
      );
      return;
    }

    try {
      const google = (window as any).google;
      if (!gisTokenClient && google?.accounts?.oauth2) {
        initGisClient();
      }

      if (gisTokenClient) {
        pendingGisPromise = { resolve, reject };
        gisTokenClient.requestAccessToken({ prompt: 'select_account' });
      } else {
        ensureGisLoaded()
          .then(() => {
            initGisClient();
            if (gisTokenClient) {
              pendingGisPromise = { resolve, reject };
              gisTokenClient.requestAccessToken({ prompt: 'select_account' });
            } else {
              reject(new Error('Google authorization client is still initializing. Please tap again in a moment.'));
            }
          })
          .catch(reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export function requestGisToken(_clientId: string): Promise<{ user: GoogleAuthUser; accessToken: string }> {
  return requestGisTokenDirect();
}

function notifyAuthSuccess(user: AuthUser, token: string) {
  cachedUser = user;
  cachedAccessToken = token;
  for (const listener of authListeners) {
    listener.onSuccess?.(user, token);
  }
}

function notifyAuthFailure() {
  cachedUser = null;
  cachedAccessToken = null;
  for (const listener of authListeners) {
    listener.onFailure?.();
  }
}

export const initAuth = (
  onAuthSuccess?: (user: AuthUser, token: string) => void,
  onAuthFailure?: () => void
) => {
  const listener = { onSuccess: onAuthSuccess, onFailure: onAuthFailure };
  authListeners.push(listener);

  if (cachedUser && cachedAccessToken) {
    onAuthSuccess?.(cachedUser, cachedAccessToken);
  }

  return () => {
    const idx = authListeners.indexOf(listener);
    if (idx !== -1) authListeners.splice(idx, 1);
  };
};

export const setManualAccessToken = async (
  token: string,
  email = 'user@google.com'
): Promise<{ user: AuthUser; accessToken: string }> => {
  const user = await fetchGoogleUserProfile(token);
  if (!user.email || user.email === 'connected-account@google.com') {
    user.email = email;
    user.displayName = email.split('@')[0];
  }
  notifyAuthSuccess(user, token);
  return { user, accessToken: token };
};

export const googleSignInRedirect = async (): Promise<void> => {
  await googleSignIn();
};

export const googleSignIn = async (): Promise<{ user: AuthUser; accessToken: string } | null> => {
  const res = await requestGisTokenDirect();
  return res;
};

export const getAccessToken = (): string | null => {
  return cachedAccessToken;
};

export const getCurrentAuthUser = (): AuthUser | null => {
  return cachedUser;
};

export const googleSignOut = async (): Promise<void> => {
  try {
    if (cachedAccessToken && (window as any).google?.accounts?.oauth2?.revoke) {
      (window as any).google.accounts.oauth2.revoke(cachedAccessToken, () => {});
    }
  } catch {}
  notifyAuthFailure();
};
