-- BintiGym RLS Policies, Column Restrictions, and Atomic RPC Functions (Phase 2 & 3)

-- =====================================================================
-- 1. Enable & Force Row-Level Security on All Tables
-- =====================================================================
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_integrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shifts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.attendance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.businesses FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_integrations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.business_users FORCE ROW LEVEL SECURITY;
ALTER TABLE public.staff FORCE ROW LEVEL SECURITY;
ALTER TABLE public.shifts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.attendance FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales FORCE ROW LEVEL SECURITY;
ALTER TABLE public.expenses FORCE ROW LEVEL SECURITY;

-- Column-level restriction: PIN hashes are strictly server-only
REVOKE SELECT (pin_hash, staff_pin_hash) ON public.businesses FROM anon, authenticated;
REVOKE SELECT (pin_hash) ON public.staff FROM anon, authenticated;

-- =====================================================================
-- 2. JWT & Auth Helper Functions
-- =====================================================================
CREATE OR REPLACE FUNCTION public.current_business_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  val text;
BEGIN
  val := auth.jwt() ->> 'business_id';
  IF val IS NULL OR val = '' THEN
    RETURN NULL;
  END IF;
  RETURN val::uuid;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.current_organization_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  val text;
BEGIN
  val := auth.jwt() ->> 'organization_id';
  IF val IS NULL OR val = '' THEN
    RETURN NULL;
  END IF;
  RETURN val::uuid;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.has_business_access(target_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT
    (public.current_business_id() IS NOT NULL AND target_business_id = public.current_business_id())
    OR (
      auth.uid() IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.business_users bu
        WHERE bu.user_id = auth.uid() AND bu.business_id = target_business_id
      )
    );
$$;

CREATE OR REPLACE FUNCTION public.has_organization_access(target_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT
    (public.current_organization_id() IS NOT NULL AND target_org_id = public.current_organization_id())
    OR (
      auth.uid() IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.business_users bu
        WHERE bu.user_id = auth.uid() AND bu.organization_id = target_org_id
      )
    );
$$;

-- =====================================================================
-- 3. Tenant-Isolated RLS Policies
-- =====================================================================

-- organizations
DROP POLICY IF EXISTS org_select ON public.organizations;
CREATE POLICY org_select ON public.organizations
  FOR SELECT TO authenticated
  USING (public.has_organization_access(id));

-- businesses
DROP POLICY IF EXISTS biz_select ON public.businesses;
CREATE POLICY biz_select ON public.businesses
  FOR SELECT TO authenticated
  USING (public.has_business_access(id));

-- business_integrations
DROP POLICY IF EXISTS biz_int_all ON public.business_integrations;
CREATE POLICY biz_int_all ON public.business_integrations
  FOR ALL TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

-- business_users
DROP POLICY IF EXISTS biz_users_select ON public.business_users;
CREATE POLICY biz_users_select ON public.business_users
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- staff
DROP POLICY IF EXISTS staff_all ON public.staff;
CREATE POLICY staff_all ON public.staff
  FOR ALL TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

-- shifts
DROP POLICY IF EXISTS shifts_all ON public.shifts;
CREATE POLICY shifts_all ON public.shifts
  FOR ALL TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

-- members (shared across branches within the same organization)
DROP POLICY IF EXISTS members_all ON public.members;
CREATE POLICY members_all ON public.members
  FOR ALL TO authenticated
  USING (public.has_organization_access(organization_id))
  WITH CHECK (public.has_organization_access(organization_id));

-- attendance (organization-wide read for cross-branch check-in feed; branch-scoped writes)
DROP POLICY IF EXISTS attendance_select ON public.attendance;
CREATE POLICY attendance_select ON public.attendance
  FOR SELECT TO authenticated
  USING (public.has_business_access(business_id) OR public.has_organization_access(organization_id));

DROP POLICY IF EXISTS attendance_insert ON public.attendance;
CREATE POLICY attendance_insert ON public.attendance
  FOR INSERT TO authenticated
  WITH CHECK (public.has_business_access(business_id));

DROP POLICY IF EXISTS attendance_update ON public.attendance;
CREATE POLICY attendance_update ON public.attendance
  FOR UPDATE TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

DROP POLICY IF EXISTS attendance_delete ON public.attendance;
CREATE POLICY attendance_delete ON public.attendance
  FOR DELETE TO authenticated
  USING (public.has_business_access(business_id));

-- sales
DROP POLICY IF EXISTS sales_all ON public.sales;
CREATE POLICY sales_all ON public.sales
  FOR ALL TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

-- expenses
DROP POLICY IF EXISTS expenses_all ON public.expenses;
CREATE POLICY expenses_all ON public.expenses
  FOR ALL TO authenticated
  USING (public.has_business_access(business_id))
  WITH CHECK (public.has_business_access(business_id));

-- =====================================================================
-- 4. Public Branch Selector & Server-Only Auth RPCs
-- =====================================================================

-- Safe branch list (names & slugs ONLY; never leaks PINs, tokens, or webhooks)
CREATE OR REPLACE FUNCTION public.list_public_branches()
RETURNS TABLE (id uuid, slug text, name text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT b.id, b.slug, b.name
  FROM public.businesses b
  ORDER BY b.name ASC
  LIMIT 100;
$$;

REVOKE ALL ON FUNCTION public.list_public_branches() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_public_branches() TO anon, authenticated;

-- Server-only helper for Edge Function `terminal-auth`
CREATE OR REPLACE FUNCTION public.authenticate_or_register_store_pin(
  p_store_name text,
  p_pin text,
  p_mode text DEFAULT 'login'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_clean_name text := trim(coalesce(p_store_name, ''));
  v_clean_pin text := trim(coalesce(p_pin, ''));
  v_slug text;
  v_org_id uuid;
  v_biz record;
  v_new_biz_id uuid;
  v_staff_pin_match boolean := false;
BEGIN
  IF v_clean_name = '' OR v_clean_pin = '' THEN
    RETURN jsonb_build_object('success', false, 'message', 'Store name and 4-digit PIN are required.');
  END IF;

  v_slug := regexp_replace(lower(v_clean_name), '[^a-z0-9]', '_', 'g');
  IF v_slug = '' THEN
    v_slug := 'binti_gym';
  END IF;

  SELECT * INTO v_biz FROM public.businesses WHERE slug = v_slug LIMIT 1;

  IF p_mode = 'verify_kiosk_exit' THEN
    IF v_biz.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'message', 'Branch not found.');
    END IF;

    IF (v_biz.pin_hash IS NOT NULL AND extensions.crypt(v_clean_pin, v_biz.pin_hash) = v_biz.pin_hash)
       OR (v_biz.staff_pin_hash IS NOT NULL AND extensions.crypt(v_clean_pin, v_biz.staff_pin_hash) = v_biz.staff_pin_hash) THEN
      RETURN jsonb_build_object(
        'success', true,
        'business_id', v_biz.id,
        'organization_id', v_biz.organization_id,
        'slug', v_biz.slug,
        'name', v_biz.name
      );
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.staff s
      WHERE s.business_id = v_biz.id
        AND s.is_active = true
        AND extensions.crypt(v_clean_pin, s.pin_hash) = s.pin_hash
    ) INTO v_staff_pin_match;

    IF v_staff_pin_match THEN
      RETURN jsonb_build_object(
        'success', true,
        'business_id', v_biz.id,
        'organization_id', v_biz.organization_id,
        'slug', v_biz.slug,
        'name', v_biz.name
      );
    END IF;

    RETURN jsonb_build_object('success', false, 'message', 'Invalid PIN code.');
  END IF;

  IF p_mode = 'login' THEN
    IF v_biz.id IS NULL THEN
      RETURN jsonb_build_object(
        'success', false,
        'message', format('Business "%s" not found. Please switch to "Register New Store" to register it with a 4-digit PIN.', v_clean_name)
      );
    END IF;

    IF v_biz.pin_hash IS NOT NULL AND extensions.crypt(v_clean_pin, v_biz.pin_hash) <> v_biz.pin_hash THEN
      RETURN jsonb_build_object(
        'success', false,
        'message', format('Incorrect 4-digit PIN code for "%s". Please enter the registered PIN.', v_biz.name)
      );
    END IF;

    RETURN jsonb_build_object(
      'success', true,
      'business_id', v_biz.id,
      'organization_id', v_biz.organization_id,
      'slug', v_biz.slug,
      'name', v_biz.name
    );
  END IF;

  -- Register mode
  IF v_biz.id IS NOT NULL THEN
    IF v_biz.pin_hash IS NOT NULL AND extensions.crypt(v_clean_pin, v_biz.pin_hash) = v_biz.pin_hash THEN
      RETURN jsonb_build_object(
        'success', true,
        'business_id', v_biz.id,
        'organization_id', v_biz.organization_id,
        'slug', v_biz.slug,
        'name', v_biz.name
      );
    END IF;

    RETURN jsonb_build_object(
      'success', false,
      'message', format('Business "%s" is already registered. Please switch to "Log In Store" and enter its registered PIN.', v_biz.name)
    );
  END IF;

  -- Attach to default shared organization so cross-branch universal check-in works seamlessly
  SELECT id INTO v_org_id FROM public.organizations WHERE slug = 'binti_gym_org' LIMIT 1;
  IF v_org_id IS NULL THEN
    INSERT INTO public.organizations (slug, name)
    VALUES ('binti_gym_org', 'Binti Gym Network')
    RETURNING id INTO v_org_id;
  END IF;

  INSERT INTO public.businesses (organization_id, slug, name, available_stores, pin_hash, staff_pin_hash)
  VALUES (
    v_org_id,
    v_slug,
    v_clean_name,
    jsonb_build_array(v_clean_name),
    extensions.crypt(v_clean_pin, extensions.gen_salt('bf', 10)),
    extensions.crypt(v_clean_pin, extensions.gen_salt('bf', 10))
  )
  RETURNING id INTO v_new_biz_id;

  RETURN jsonb_build_object(
    'success', true,
    'is_new', true,
    'business_id', v_new_biz_id,
    'organization_id', v_org_id,
    'slug', v_slug,
    'name', v_clean_name
  );
END;
$$;

REVOKE ALL ON FUNCTION public.authenticate_or_register_store_pin(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authenticate_or_register_store_pin(text, text, text) TO service_role;

-- =====================================================================
-- 5. Atomic Business Operation RPCs (1 round-trip, transactional)
-- =====================================================================

CREATE OR REPLACE FUNCTION public.normalize_phone_bn(p_phone text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  digits text;
BEGIN
  IF p_phone IS NULL OR trim(p_phone) = '' THEN
    RETURN '';
  END IF;
  digits := regexp_replace(trim(p_phone), '\D', '', 'g');
  IF digits = '' THEN
    RETURN lower(trim(p_phone));
  END IF;
  IF left(digits, 3) = '673' AND length(digits) > 3 THEN
    RETURN substring(digits FROM 4);
  END IF;
  IF left(digits, 1) = '0' AND length(digits) > 1 THEN
    RETURN substring(digits FROM 2);
  END IF;
  RETURN digits;
END;
$$;

CREATE OR REPLACE FUNCTION public.compute_member_status(p_end_date date, p_ref_date date DEFAULT ((now() AT TIME ZONE 'Asia/Brunei')::date))
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_diff integer;
BEGIN
  IF p_end_date IS NULL THEN
    RETURN 'Active';
  END IF;
  v_diff := p_end_date - p_ref_date;
  IF v_diff < 0 THEN
    RETURN 'Expired';
  ELSIF v_diff <= 7 THEN
    RETURN 'Expiring Soon';
  END IF;
  RETURN 'Active';
END;
$$;

-- Single-roundtrip atomic Check-In by Phone or Member Code
CREATE OR REPLACE FUNCTION public.checkin_member_atomic(
  p_business_id uuid,
  p_lookup text,
  p_mode text DEFAULT 'phone',
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean text := trim(coalesce(p_lookup, ''));
  v_norm_phone text := public.normalize_phone_bn(v_clean);
  v_org_id uuid;
  v_matches jsonb := '[]'::jsonb;
  v_count integer := 0;
  v_member record;
  v_status text;
  v_att_id uuid;
  v_now timestamptz := now();
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  IF v_clean = '' THEN
    RETURN jsonb_build_object('success', false, 'notFound', true, 'message', 'Please enter a valid phone number or Member ID.');
  END IF;

  SELECT organization_id INTO v_org_id FROM public.businesses WHERE id = p_business_id;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  IF p_mode = 'id' THEN
    SELECT * INTO v_member
    FROM public.members m
    WHERE m.organization_id = v_org_id
      AND (
        lower(m.member_code) = lower(v_clean)
        OR (v_norm_phone <> '' AND m.phone_normalized = v_norm_phone)
      )
    LIMIT 1;

    IF v_member.id IS NULL THEN
      RETURN jsonb_build_object('success', false, 'notFound', true, 'message', format('Member ID #%s not found.', v_clean));
    END IF;
    v_count := 1;
  ELSE
    WITH matched AS (
      SELECT *
      FROM public.members m
      WHERE m.organization_id = v_org_id
        AND (
          (v_norm_phone <> '' AND m.phone_normalized = v_norm_phone)
          OR lower(m.phone) = lower(v_clean)
          OR lower(m.member_code) = lower(v_clean)
        )
      LIMIT 5
    )
    SELECT
      count(*),
      coalesce(jsonb_agg(jsonb_build_object(
        'id', id,
        'memberId', member_code,
        'fullName', name,
        'phone', phone,
        'plan', plan,
        'planType', plan,
        'status', public.compute_member_status(end_date),
        'expirationDate', to_char(end_date, 'YYYY-MM-DD')
      )), '[]'::jsonb)
    INTO v_count, v_matches
    FROM matched;

    IF v_count = 0 THEN
      RETURN jsonb_build_object(
        'success', false,
        'notFound', true,
        'message', format('No registered member found with phone: "%s". Please enter the exact phone number registered on your account.', v_clean)
      );
    END IF;

    IF v_count > 1 THEN
      RETURN jsonb_build_object('success', true, 'multiple', true, 'members', v_matches);
    END IF;

    SELECT *
    INTO v_member
    FROM public.members m
    WHERE m.organization_id = v_org_id
      AND (
        (v_norm_phone <> '' AND m.phone_normalized = v_norm_phone)
        OR lower(m.phone) = lower(v_clean)
        OR lower(m.member_code) = lower(v_clean)
      )
    LIMIT 1;
  END IF;

  v_status := public.compute_member_status(v_member.end_date);

  IF v_status = 'Expired' THEN
    RETURN jsonb_build_object(
      'success', false,
      'isExpired', true,
      'message', format(
        'Check-in blocked: Membership for %s is EXPIRED (ended on %s). Current status is Expired. Please renew membership at the front desk.',
        v_member.name,
        coalesce(to_char(v_member.end_date, 'YYYY-MM-DD'), 'N/A')
      ),
      'members', jsonb_build_array(jsonb_build_object(
        'memberId', v_member.member_code,
        'fullName', v_member.name,
        'phone', v_member.phone,
        'plan', v_member.plan,
        'planType', v_member.plan,
        'status', 'Expired',
        'expirationDate', to_char(v_member.end_date, 'YYYY-MM-DD')
      ))
    );
  END IF;

  INSERT INTO public.attendance (
    business_id, organization_id, member_id, member_code, name, phone, plan, status, occurred_at, device_id
  ) VALUES (
    p_business_id, v_org_id, v_member.id, v_member.member_code, v_member.name, v_member.phone, v_member.plan, v_status, v_now, p_device_id
  )
  RETURNING id INTO v_att_id;

  RETURN jsonb_build_object(
    'success', true,
    'attendanceId', v_att_id,
    'message', format('Welcome back, %s!', v_member.name),
    'members', jsonb_build_array(jsonb_build_object(
      'memberId', v_member.member_code,
      'fullName', v_member.name,
      'phone', v_member.phone,
      'plan', v_member.plan,
      'planType', v_member.plan,
      'status', v_status,
      'expirationDate', to_char(v_member.end_date, 'YYYY-MM-DD')
    ))
  );
END;
$$;

-- Atomic Register Member + Sale
CREATE OR REPLACE FUNCTION public.register_member_atomic(
  p_business_id uuid,
  p_member_code text,
  p_name text,
  p_phone text,
  p_plan_type text,
  p_price numeric,
  p_start_date date,
  p_end_date date,
  p_payment_method text DEFAULT 'Cash',
  p_staff_name text DEFAULT 'Duty Staff',
  p_occurred_at timestamptz DEFAULT now(),
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id uuid;
  v_store_name text;
  v_code text := nullif(trim(coalesce(p_member_code, '')), '');
  v_member_id uuid;
  v_sale_id uuid;
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT organization_id, name INTO v_org_id, v_store_name FROM public.businesses WHERE id = p_business_id;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'Business not found';
  END IF;

  IF v_code IS NULL THEN
    v_code := 'MEM-' || floor(100000 + random() * 900000)::int::text;
  END IF;

  INSERT INTO public.members (
    organization_id, member_code, name, phone, phone_normalized, plan,
    start_date, end_date, price, registered_business_id, registered_store_name, device_id
  ) VALUES (
    v_org_id, v_code, trim(p_name), trim(coalesce(p_phone, '')), public.normalize_phone_bn(p_phone),
    p_plan_type, coalesce(p_start_date, (now() AT TIME ZONE 'Asia/Brunei')::date), p_end_date,
    greatest(0, coalesce(p_price, 0)), p_business_id, v_store_name, p_device_id
  )
  ON CONFLICT (organization_id, member_code) DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    phone_normalized = EXCLUDED.phone_normalized,
    plan = EXCLUDED.plan,
    start_date = EXCLUDED.start_date,
    end_date = EXCLUDED.end_date,
    price = EXCLUDED.price,
    device_id = EXCLUDED.device_id
  RETURNING id INTO v_member_id;

  INSERT INTO public.sales (
    business_id, member_id, occurred_at, category, customer, phone, payment_method, amount, staff_name, device_id
  ) VALUES (
    p_business_id, v_member_id, coalesce(p_occurred_at, now()), 'Membership',
    format('%s (%s)', trim(p_name), p_plan_type), trim(coalesce(p_phone, '')),
    coalesce(nullif(trim(p_payment_method), ''), 'Cash'), greatest(0, coalesce(p_price, 0)),
    coalesce(nullif(trim(p_staff_name), ''), 'Duty Staff'), p_device_id
  )
  RETURNING id INTO v_sale_id;

  RETURN jsonb_build_object(
    'success', true,
    'memberId', v_code,
    'memberUuid', v_member_id,
    'saleId', v_sale_id,
    'status', public.compute_member_status(p_end_date)
  );
END;
$$;

-- Atomic Renew Member + Sale
CREATE OR REPLACE FUNCTION public.renew_member_atomic(
  p_business_id uuid,
  p_member_code text,
  p_plan_type text,
  p_price numeric,
  p_new_end_date date DEFAULT NULL,
  p_payment_method text DEFAULT 'Cash',
  p_staff_name text DEFAULT 'Duty Staff',
  p_occurred_at timestamptz DEFAULT now(),
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id uuid;
  v_store_name text;
  v_member record;
  v_base_date date;
  v_end_date date;
  v_today date := (now() AT TIME ZONE 'Asia/Brunei')::date;
  v_sale_id uuid;
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT organization_id, name INTO v_org_id, v_store_name FROM public.businesses WHERE id = p_business_id;
  SELECT * INTO v_member
  FROM public.members
  WHERE organization_id = v_org_id AND lower(member_code) = lower(trim(p_member_code))
  LIMIT 1;

  IF v_member.id IS NULL THEN
    RAISE EXCEPTION 'Member % not found', p_member_code;
  END IF;

  IF p_new_end_date IS NOT NULL THEN
    v_end_date := p_new_end_date;
  ELSE
    v_base_date := greatest(coalesce(v_member.end_date, v_today), v_today);
    IF lower(p_plan_type) LIKE '%year%' OR lower(p_plan_type) LIKE '%annual%' THEN
      v_end_date := (v_base_date + interval '1 year')::date;
    ELSIF lower(p_plan_type) LIKE '%week%' THEN
      v_end_date := (v_base_date + interval '7 days')::date;
    ELSE
      v_end_date := (v_base_date + interval '1 month')::date;
    END IF;
  END IF;

  UPDATE public.members
  SET
    plan = p_plan_type,
    end_date = v_end_date,
    last_renewed_business_id = p_business_id,
    last_renewed_store_name = v_store_name,
    device_id = p_device_id
  WHERE id = v_member.id;

  INSERT INTO public.sales (
    business_id, member_id, occurred_at, category, customer, phone, payment_method, amount, staff_name, device_id
  ) VALUES (
    p_business_id, v_member.id, coalesce(p_occurred_at, now()), 'Membership',
    format('Renewal: Member #%s (%s)', v_member.member_code, p_plan_type), v_member.phone,
    coalesce(nullif(trim(p_payment_method), ''), 'Cash'), greatest(0, coalesce(p_price, 0)),
    coalesce(nullif(trim(p_staff_name), ''), 'Duty Staff'), p_device_id
  )
  RETURNING id INTO v_sale_id;

  RETURN jsonb_build_object(
    'success', true,
    'memberId', v_member.member_code,
    'endDate', to_char(v_end_date, 'YYYY-MM-DD'),
    'saleId', v_sale_id,
    'status', public.compute_member_status(v_end_date)
  );
END;
$$;

-- Atomic Walk-In Guest Attendance + Sale
CREATE OR REPLACE FUNCTION public.record_walkin_atomic(
  p_business_id uuid,
  p_name text,
  p_phone text DEFAULT '-',
  p_amount numeric DEFAULT 4,
  p_payment_method text DEFAULT 'Cash',
  p_staff_name text DEFAULT 'Duty Staff',
  p_occurred_at timestamptz DEFAULT now(),
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_id uuid;
  v_att_id uuid;
  v_sale_id uuid;
  v_guest text := coalesce(nullif(trim(p_name), ''), 'Walk-In Guest');
  v_phone text := coalesce(nullif(trim(p_phone), ''), '-');
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  SELECT organization_id INTO v_org_id FROM public.businesses WHERE id = p_business_id;

  INSERT INTO public.attendance (
    business_id, organization_id, member_code, name, phone, plan, status, occurred_at, device_id
  ) VALUES (
    p_business_id, v_org_id, 'GUEST', v_guest, v_phone, 'Walk-In Pass', 'Active', coalesce(p_occurred_at, now()), p_device_id
  )
  RETURNING id INTO v_att_id;

  INSERT INTO public.sales (
    business_id, occurred_at, category, customer, phone, payment_method, amount, staff_name, device_id
  ) VALUES (
    p_business_id, coalesce(p_occurred_at, now()), 'Walk-In', format('%s (Walk-In)', v_guest),
    v_phone, coalesce(nullif(trim(p_payment_method), ''), 'Cash'), greatest(0, coalesce(p_amount, 0)),
    coalesce(nullif(trim(p_staff_name), ''), 'Duty Staff'), p_device_id
  )
  RETURNING id INTO v_sale_id;

  RETURN jsonb_build_object('success', true, 'attendanceId', v_att_id, 'saleId', v_sale_id);
END;
$$;

-- Atomic Shift Start / End
CREATE OR REPLACE FUNCTION public.start_shift_atomic(
  p_business_id uuid,
  p_shift_code text,
  p_staff_name text,
  p_shift_title text DEFAULT 'Duty Shift',
  p_start_time text DEFAULT '',
  p_start_timestamp bigint DEFAULT NULL,
  p_starting_float numeric DEFAULT 0,
  p_notes text DEFAULT '',
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_code text := coalesce(nullif(trim(p_shift_code), ''), 'shift-' || extract(epoch from now())::bigint::text);
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  UPDATE public.shifts
  SET status = 'closed', ended_at = now(), end_time = to_char(now() AT TIME ZONE 'Asia/Brunei', 'HH12:MI AM')
  WHERE business_id = p_business_id AND status = 'active';

  INSERT INTO public.shifts (
    business_id, shift_code, staff_name, shift_title, start_time, start_timestamp, starting_float, status, notes, device_id
  ) VALUES (
    p_business_id, v_code, trim(p_staff_name), coalesce(nullif(trim(p_shift_title), ''), 'Duty Shift'),
    coalesce(nullif(trim(p_start_time), ''), to_char(now() AT TIME ZONE 'Asia/Brunei', 'HH12:MI AM')),
    coalesce(p_start_timestamp, (extract(epoch from now()) * 1000)::bigint),
    greatest(0, coalesce(p_starting_float, 0)), 'active', coalesce(p_notes, ''), p_device_id
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('success', true, 'id', v_id, 'shiftCode', v_code);
END;
$$;

CREATE OR REPLACE FUNCTION public.end_shift_atomic(p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  UPDATE public.shifts
  SET status = 'closed', ended_at = now(), end_time = to_char(now() AT TIME ZONE 'Asia/Brunei', 'HH12:MI AM')
  WHERE business_id = p_business_id AND status = 'active';

  RETURN jsonb_build_object('success', true);
END;
$$;

-- Transactional Clear Data to Zero for current branch
CREATE OR REPLACE FUNCTION public.clear_business_data_to_zero(p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  DELETE FROM public.attendance WHERE business_id = p_business_id;
  DELETE FROM public.sales WHERE business_id = p_business_id;
  DELETE FROM public.expenses WHERE business_id = p_business_id;
  DELETE FROM public.shifts WHERE business_id = p_business_id;

  RETURN jsonb_build_object('success', true);
END;
$$;

REVOKE ALL ON FUNCTION public.checkin_member_atomic(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.register_member_atomic(uuid, text, text, text, text, numeric, date, date, text, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.renew_member_atomic(uuid, text, text, numeric, date, text, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_walkin_atomic(uuid, text, text, numeric, text, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.start_shift_atomic(uuid, text, text, text, text, bigint, numeric, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.end_shift_atomic(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.clear_business_data_to_zero(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.checkin_member_atomic(uuid, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.register_member_atomic(uuid, text, text, text, text, numeric, date, date, text, text, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.renew_member_atomic(uuid, text, text, numeric, date, text, text, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_walkin_atomic(uuid, text, text, numeric, text, text, timestamptz, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_shift_atomic(uuid, text, text, text, text, bigint, numeric, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.end_shift_atomic(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.clear_business_data_to_zero(uuid) TO authenticated;
