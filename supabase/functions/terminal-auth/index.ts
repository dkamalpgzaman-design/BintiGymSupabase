// Supabase Edge Function: terminal-auth
// Verifies 4-digit store/kiosk PINs against pgcrypto bcrypt hashes on the server
// and issues short-lived scoped JWTs for tenant-isolated RLS access.
//
// Required server-side secrets (never expose in Vite frontend):
// - SUPABASE_URL
// - SUPABASE_SERVICE_ROLE_KEY
// - SUPABASE_JWT_SECRET

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function getCorsHeaders(req: Request): Record<string, string> {
  const configured = Deno.env.get('ALLOWED_ORIGIN') || '';
  const reqOrigin = req.headers.get('origin') || '';
  let allowedOrigin = '';

  if (configured) {
    const list = configured.split(',').map((o) => o.trim()).filter(Boolean);
    if (reqOrigin && list.includes(reqOrigin)) {
      allowedOrigin = reqOrigin;
    } else if (list.length > 0) {
      allowedOrigin = list[0];
    }
  } else if (reqOrigin) {
    allowedOrigin = reqOrigin;
  }

  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
  if (allowedOrigin) {
    headers['Access-Control-Allow-Origin'] = allowedOrigin;
  }
  return headers;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwtHs256(payload: Record<string, unknown>, secret: string): Promise<string> {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

Deno.serve(async (req: Request) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ success: false, message: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const jwtSecret = Deno.env.get('SUPABASE_JWT_SECRET');

    if (!supabaseUrl || !serviceRoleKey || !jwtSecret) {
      return new Response(
        JSON.stringify({
          success: false,
          message: 'Server authentication secrets are not configured.',
        }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const body = await req.json().catch(() => ({}));
    const storeName = typeof body.storeName === 'string' ? body.storeName.trim() : '';
    const pin = typeof body.pin === 'string' ? body.pin.trim() : '';
    const mode = body.mode === 'register' || body.mode === 'verify_kiosk_exit' ? body.mode : 'login';

    if (!storeName || !pin) {
      return new Response(
        JSON.stringify({ success: false, message: 'Store name and 4-digit PIN are required.' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data, error } = await adminClient.rpc('authenticate_or_register_store_pin', {
      p_store_name: storeName,
      p_pin: pin,
      p_mode: mode,
    });

    if (error) {
      return new Response(
        JSON.stringify({ success: false, message: error.message || 'Authentication query failed.' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!data?.success) {
      return new Response(
        JSON.stringify({ success: false, message: data?.message || 'Invalid store credentials.' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (mode === 'verify_kiosk_exit') {
      return new Response(
        JSON.stringify({
          success: true,
          businessName: data.name,
          businessId: data.business_id,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expiresInSec = 60 * 60 * 12; // 12-hour terminal shift token

    const token = await signJwtHs256(
      {
        iss: 'supabase',
        aud: 'authenticated',
        role: 'authenticated',
        sub: data.business_id,
        business_id: data.business_id,
        organization_id: data.organization_id,
        store_slug: data.slug,
        store_name: data.name,
        iat: nowSec,
        exp: nowSec + expiresInSec,
      },
      jwtSecret
    );

    return new Response(
      JSON.stringify({
        success: true,
        token,
        expiresAt: (nowSec + expiresInSec) * 1000,
        businessId: data.business_id,
        organizationId: data.organization_id,
        businessName: data.name,
        storeSlug: data.slug,
        isNew: Boolean(data.is_new),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(
      JSON.stringify({ success: false, message: err?.message || 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
