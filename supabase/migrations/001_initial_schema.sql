-- BintiGym PostgreSQL Schema (Phase 2)
-- Designed for Supabase Free Tier efficiency, multi-branch tenant isolation,
-- and Asia/Brunei (UTC+8) POS & Check-In operations.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Organizations (groups branches that share the universal member directory)
CREATE TABLE IF NOT EXISTS public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Businesses / Gym Branches
CREATE TABLE IF NOT EXISTS public.businesses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  name text NOT NULL,
  available_stores jsonb NOT NULL DEFAULT '[]'::jsonb,
  pin_hash text,
  staff_pin_hash text,
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS businesses_org_idx ON public.businesses (organization_id);

-- 3. Business External Integrations (non-secret Sheet metadata & webhook URL, separated from public branch list)
-- NOTE: Google OAuth access tokens are NOT stored in the database; they stay ephemeral in client memory.
CREATE TABLE IF NOT EXISTS public.business_integrations (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  spreadsheet_id text,
  spreadsheet_url text,
  spreadsheet_title text,
  apps_script_webhook_url text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 4. Optional Supabase Auth user-to-business mapping (for owner/staff Supabase Auth accounts)
CREATE TABLE IF NOT EXISTS public.business_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'staff' CHECK (role IN ('owner', 'manager', 'staff')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, business_id)
);

CREATE INDEX IF NOT EXISTS business_users_user_idx ON public.business_users (user_id);

-- 5. Staff Accounts per Branch
CREATE TABLE IF NOT EXISTS public.staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  staff_code text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  pin_hash text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  registered_at timestamptz NOT NULL DEFAULT now(),
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, staff_code)
);

CREATE INDEX IF NOT EXISTS staff_business_active_idx ON public.staff (business_id, is_active);

-- 6. Duty Shifts per Branch
CREATE TABLE IF NOT EXISTS public.shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  shift_code text NOT NULL,
  staff_id uuid REFERENCES public.staff(id) ON DELETE SET NULL,
  staff_name text NOT NULL,
  shift_title text NOT NULL DEFAULT 'Duty Shift',
  start_time text NOT NULL,
  start_timestamp bigint NOT NULL,
  end_time text,
  ended_at timestamptz,
  starting_float numeric(12,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
  notes text NOT NULL DEFAULT '',
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, shift_code)
);

CREATE UNIQUE INDEX IF NOT EXISTS shifts_one_active_per_business_idx
  ON public.shifts (business_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS shifts_business_started_idx
  ON public.shifts (business_id, start_timestamp DESC);

-- 7. Universal Members Directory (shared across branches of the same organization)
CREATE TABLE IF NOT EXISTS public.members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  member_code text NOT NULL,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  phone_normalized text NOT NULL DEFAULT '',
  plan text NOT NULL DEFAULT 'Standard Monthly',
  start_date date NOT NULL DEFAULT (timezone('Asia/Brunei', now())::date),
  end_date date,
  price numeric(12,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  registered_business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  registered_store_name text,
  last_renewed_business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  last_renewed_store_name text,
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, member_code)
);

CREATE INDEX IF NOT EXISTS members_org_phone_norm_idx
  ON public.members (organization_id, phone_normalized)
  WHERE phone_normalized <> '';

CREATE INDEX IF NOT EXISTS members_org_code_idx
  ON public.members (organization_id, member_code);

CREATE INDEX IF NOT EXISTS members_org_end_date_idx
  ON public.members (organization_id, end_date);

CREATE INDEX IF NOT EXISTS members_org_start_date_idx
  ON public.members (organization_id, start_date DESC);

-- 8. Attendance & Check-In History
CREATE TABLE IF NOT EXISTS public.attendance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  member_id uuid REFERENCES public.members(id) ON DELETE SET NULL,
  member_code text,
  name text NOT NULL,
  phone text NOT NULL DEFAULT '',
  plan text NOT NULL DEFAULT 'Standard Monthly',
  status text NOT NULL DEFAULT 'Active',
  occurred_at timestamptz NOT NULL DEFAULT now(),
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS attendance_business_occurred_idx
  ON public.attendance (business_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS attendance_org_occurred_idx
  ON public.attendance (organization_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS attendance_member_occurred_idx
  ON public.attendance (member_id, occurred_at DESC)
  WHERE member_id IS NOT NULL;

-- 9. Sales & Transactions
CREATE TABLE IF NOT EXISTS public.sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  member_id uuid REFERENCES public.members(id) ON DELETE SET NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  category text NOT NULL,
  customer text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  item_name text,
  qty integer NOT NULL DEFAULT 1 CHECK (qty >= 1),
  class_name text,
  client_name text,
  trainer_name text,
  sessions text,
  payment_method text NOT NULL DEFAULT 'Cash',
  amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  staff_name text NOT NULL DEFAULT 'Duty Staff',
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sales_business_occurred_idx
  ON public.sales (business_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS sales_business_category_idx
  ON public.sales (business_id, category, occurred_at DESC);

-- 10. Expenses & PT Payouts
CREATE TABLE IF NOT EXISTS public.expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  category text NOT NULL,
  description text NOT NULL DEFAULT '',
  trainer_name text,
  payment_method text NOT NULL DEFAULT 'Cash',
  amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  staff_name text NOT NULL DEFAULT 'Duty Staff',
  device_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS expenses_business_occurred_idx
  ON public.expenses (business_id, occurred_at DESC);

-- Automatic updated_at trigger
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_organizations_updated_at ON public.organizations;
CREATE TRIGGER trg_organizations_updated_at BEFORE UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_businesses_updated_at ON public.businesses;
CREATE TRIGGER trg_businesses_updated_at BEFORE UPDATE ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_business_integrations_updated_at ON public.business_integrations;
CREATE TRIGGER trg_business_integrations_updated_at BEFORE UPDATE ON public.business_integrations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_staff_updated_at ON public.staff;
CREATE TRIGGER trg_staff_updated_at BEFORE UPDATE ON public.staff FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_shifts_updated_at ON public.shifts;
CREATE TRIGGER trg_shifts_updated_at BEFORE UPDATE ON public.shifts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_members_updated_at ON public.members;
CREATE TRIGGER trg_members_updated_at BEFORE UPDATE ON public.members FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_attendance_updated_at ON public.attendance;
CREATE TRIGGER trg_attendance_updated_at BEFORE UPDATE ON public.attendance FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_sales_updated_at ON public.sales;
CREATE TRIGGER trg_sales_updated_at BEFORE UPDATE ON public.sales FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_expenses_updated_at ON public.expenses;
CREATE TRIGGER trg_expenses_updated_at BEFORE UPDATE ON public.expenses FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

