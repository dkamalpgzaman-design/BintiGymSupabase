# BintiGym: Firebase Firestore to Supabase Migration Runbook

This guide covers deploying the Supabase backend, migrating existing production Firestore data safely (without deleting or modifying your existing Firebase database), cutting over the frontend, and rolling back if needed.

---

## 1. Prerequisites
- A Supabase project created on **Supabase Free** (or Pro).
- Supabase CLI (`npm i -g supabase`) or access to the Supabase Dashboard SQL Editor.
- Firebase service account JSON key with read-only `Cloud Datastore Viewer` permission (used strictly for `scripts/export-firestore.mjs`).
- Node.js 20+.

---

## 2. Provision Database Schema, RLS, RPCs & Edge Function

### Step 2.1 — Apply PostgreSQL Migrations
Run all files in `supabase/migrations/` in numeric order inside Supabase SQL Editor (or via `supabase db push`):
1. `supabase/migrations/001_initial_schema.sql` — tables, constraints, `Asia/Brunei` defaults, indexes, triggers.
2. `supabase/migrations/002_rls_and_rpcs.sql` — `FORCE ROW LEVEL SECURITY`, `REVOKE SELECT (pin_hash, staff_pin_hash)`, `list_public_branches()`, and atomic transactional RPCs (`checkin_member_atomic`, `register_member_atomic`, `renew_member_atomic`, `record_walkin_atomic`, `start_shift_atomic`, `end_shift_atomic`, `clear_business_data_to_zero`).
3. `supabase/migrations/003_staff_rpc.sql` — server-side bcrypt PIN hashing for staff accounts.
4. `supabase/migrations/004_migration_import_rpc.sql` — `service_role`-only import helpers.
5. `supabase/migrations/005_realtime_publication.sql` — enables `supabase_realtime` publication + `REPLICA IDENTITY FULL` on `attendance`, `sales`, `expenses`, `shifts`, and `members` for cross-device live sync.

### Step 2.2 — Configure Edge Function `terminal-auth`
Deploy `supabase/functions/terminal-auth/index.ts` and set the required server secrets in Supabase Dashboard (**Edge Functions -> Secrets**) or via CLI:

```bash
supabase secrets set \
  SUPABASE_URL="https://YOUR_PROJECT_REF.supabase.co" \
  SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY" \
  SUPABASE_JWT_SECRET="YOUR_PROJECT_JWT_SECRET" \
  ALLOWED_ORIGIN="https://your-production-domain.com"

supabase functions deploy terminal-auth --no-verify-jwt
```

> **Security Note:** Never prefix `SUPABASE_SERVICE_ROLE_KEY` or `SUPABASE_JWT_SECRET` with `VITE_`. Only `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` belong in the browser bundle.

### Step 2.3 — Verify Realtime Replication (Automated via Migration 005)
Migration `005_realtime_publication.sql` automatically enables `supabase_realtime` and `REPLICA IDENTITY FULL` for:
- `attendance`
- `sales`
- `expenses`
- `shifts`
- `members`

You can confirm this in **Supabase Dashboard -> Database -> Publications -> `supabase_realtime`**. Do **not** broadcast internal auth tables (`businesses`, `staff`) unnecessarily.

---

## 3. Data Migration (Zero-Destructive Export -> Import -> Verify)

Your existing Firebase Firestore database is opened **read-only** during export and left completely intact as your instant rollback target.

```bash
# 1. Export all branches, attendance, sales, expenses, staff, shifts, and members
GOOGLE_APPLICATION_CREDENTIALS="/path/to/firebase-service-account.json" \
FIREBASE_PROJECT_ID="gen-lang-client-0362200550" \
FIREBASE_DATABASE_ID="ai-studio-bintigymsupabase-3bf2300b-3632-4453-bc03-6382a0e7dadd" \
node scripts/export-firestore.mjs

# 2. Import into Supabase PostgreSQL (PINs are automatically bcrypt-hashed)
SUPABASE_URL="https://YOUR_PROJECT_REF.supabase.co" \
SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY" \
node scripts/import-supabase.mjs migration-backup/latest.json

# 3. Verify row counts & gross revenue / expense totals match
SUPABASE_URL="https://YOUR_PROJECT_REF.supabase.co" \
SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY" \
node scripts/verify-migration.mjs migration-backup/latest.json
```

---

## 4. Production Cutover Checklist
1. Configure hosting environment variables (Cloudflare Pages / Vercel / Netlify):
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
   - `VITE_GOOGLE_CLIENT_ID`
2. In **Google Cloud Console -> APIs & Services -> Credentials -> OAuth 2.0 Client ID**, ensure your production origin (e.g., `https://bintigym.pages.dev`) is listed under **Authorized JavaScript origins** so the Firebase-free GIS Google Sheets sync works on staff tablets and desktops.
3. Freeze writes on the old deployment for ~2 minutes, re-run Export -> Import -> Verify one final time, and deploy the new build (`npm run build`).
4. Smoke-test on one staff terminal:
   - Log in with branch name & 4-digit PIN (verifies `terminal-auth` + JWT RLS).
   - Start a duty shift, record a Walk-In or POS sale, register/renew a member, and verify `/checkin` Kiosk Mode.

---

## 5. Free-Tier Limits & Operations Guide (Supabase Free Plan)
Current documented Supabase Free plan ceilings:
- **Database storage**: 500 MB
- **Network egress**: 5 GB standard + 5 GB cached egress / month
- **API requests**: Unlimited
- **Realtime**: 200 concurrent connections, 2M messages / month, 256 KB max payload
- **Edge Functions**: 500,000 invocations / month
- **Inactivity policy**: Projects with zero database activity for **7 consecutive days** are auto-paused. Because gym terminals log check-ins daily, active gyms stay awake naturally; during closed holidays, run a simple scheduled `GET` to `/rest/v1/rpc/list_public_branches` or keep an uptime ping configured.

---

## 6. Instant Rollback Plan
1. Keep the prior Firebase hosting deployment URL or previous Git commit tagged before cutover (`git tag pre-supabase-cutover`).
2. Existing Firestore rules, schema, and production data were never modified or deleted.
3. If an unexpected issue arises during the cutover window, re-deploy the tagged Firebase commit and export any net-new Supabase rows via SQL/CSV if needed.
