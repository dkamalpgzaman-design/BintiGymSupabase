-- Server-only helper RPCs for one-time Firestore -> Supabase data migration (service_role only)

CREATE OR REPLACE FUNCTION public.migration_upsert_business_with_pins(
  p_organization_slug text,
  p_organization_name text,
  p_slug text,
  p_name text,
  p_available_stores jsonb DEFAULT '[]'::jsonb,
  p_pin text DEFAULT NULL,
  p_staff_pin text DEFAULT NULL,
  p_spreadsheet_id text DEFAULT NULL,
  p_spreadsheet_url text DEFAULT NULL,
  p_spreadsheet_title text DEFAULT NULL,
  p_webhook_url text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_org_id uuid;
  v_biz_id uuid;
  v_pin_hash text;
  v_staff_pin_hash text;
BEGIN
  INSERT INTO public.organizations (slug, name)
  VALUES (coalesce(nullif(trim(p_organization_slug), ''), 'binti_gym_org'), coalesce(nullif(trim(p_organization_name), ''), 'Binti Gym Network'))
  ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO v_org_id;

  v_pin_hash := CASE WHEN p_pin IS NOT NULL AND trim(p_pin) <> '' THEN extensions.crypt(trim(p_pin), extensions.gen_salt('bf', 10)) ELSE NULL END;
  v_staff_pin_hash := CASE WHEN p_staff_pin IS NOT NULL AND trim(p_staff_pin) <> '' THEN extensions.crypt(trim(p_staff_pin), extensions.gen_salt('bf', 10)) ELSE v_pin_hash END;

  INSERT INTO public.businesses (organization_id, slug, name, available_stores, pin_hash, staff_pin_hash)
  VALUES (
    v_org_id,
    p_slug,
    trim(p_name),
    coalesce(nullif(p_available_stores, '[]'::jsonb), jsonb_build_array(trim(p_name))),
    v_pin_hash,
    v_staff_pin_hash
  )
  ON CONFLICT (slug) DO UPDATE SET
    name = EXCLUDED.name,
    available_stores = EXCLUDED.available_stores,
    pin_hash = COALESCE(v_pin_hash, public.businesses.pin_hash),
    staff_pin_hash = COALESCE(v_staff_pin_hash, public.businesses.staff_pin_hash)
  RETURNING id INTO v_biz_id;

  IF p_spreadsheet_id IS NOT NULL OR p_webhook_url IS NOT NULL THEN
    INSERT INTO public.business_integrations (business_id, spreadsheet_id, spreadsheet_url, spreadsheet_title, apps_script_webhook_url)
    VALUES (v_biz_id, p_spreadsheet_id, p_spreadsheet_url, p_spreadsheet_title, p_webhook_url)
    ON CONFLICT (business_id) DO UPDATE SET
      spreadsheet_id = COALESCE(EXCLUDED.spreadsheet_id, public.business_integrations.spreadsheet_id),
      spreadsheet_url = COALESCE(EXCLUDED.spreadsheet_url, public.business_integrations.spreadsheet_url),
      spreadsheet_title = COALESCE(EXCLUDED.spreadsheet_title, public.business_integrations.spreadsheet_title),
      apps_script_webhook_url = COALESCE(EXCLUDED.apps_script_webhook_url, public.business_integrations.apps_script_webhook_url);
  END IF;

  RETURN jsonb_build_object('organization_id', v_org_id, 'business_id', v_biz_id);
END;
$$;

REVOKE ALL ON FUNCTION public.migration_upsert_business_with_pins(text, text, text, text, jsonb, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.migration_upsert_business_with_pins(text, text, text, text, jsonb, text, text, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.migration_upsert_staff_with_pin(
  p_business_id uuid,
  p_staff_code text,
  p_name text,
  p_phone text DEFAULT '',
  p_pin text DEFAULT '',
  p_registered_at timestamptz DEFAULT now()
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_id uuid;
  v_hash text;
BEGIN
  v_hash := CASE
    WHEN p_pin IS NOT NULL AND trim(p_pin) <> '' THEN extensions.crypt(trim(p_pin), extensions.gen_salt('bf', 10))
    ELSE ''
  END;

  INSERT INTO public.staff (business_id, staff_code, name, phone, pin_hash, is_active, registered_at)
  VALUES (p_business_id, p_staff_code, trim(p_name), coalesce(trim(p_phone), ''), v_hash, true, coalesce(p_registered_at, now()))
  ON CONFLICT (business_id, staff_code) DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    pin_hash = CASE WHEN v_hash <> '' THEN v_hash ELSE public.staff.pin_hash END,
    is_active = true
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.migration_upsert_staff_with_pin(uuid, text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.migration_upsert_staff_with_pin(uuid, text, text, text, text, timestamptz) TO service_role;
