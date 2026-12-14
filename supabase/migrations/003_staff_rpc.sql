-- Server-side Staff PIN hashing & paginated summary RPCs

CREATE OR REPLACE FUNCTION public.upsert_staff_with_pin(
  p_business_id uuid,
  p_staff_code text,
  p_name text,
  p_phone text DEFAULT '',
  p_pin text DEFAULT '',
  p_device_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_code text := coalesce(nullif(trim(p_staff_code), ''), 'STF-' || floor(100 + random() * 900)::int::text);
  v_pin text := trim(coalesce(p_pin, ''));
  v_id uuid;
BEGIN
  IF NOT public.has_business_access(p_business_id) THEN
    RAISE EXCEPTION 'Unauthorized business access';
  END IF;

  IF trim(coalesce(p_name, '')) = '' THEN
    RAISE EXCEPTION 'Staff name is required';
  END IF;

  IF v_pin = '' THEN
    RAISE EXCEPTION 'Staff PIN is required';
  END IF;

  INSERT INTO public.staff (
    business_id, staff_code, name, phone, pin_hash, is_active, device_id
  ) VALUES (
    p_business_id,
    v_code,
    trim(p_name),
    trim(coalesce(p_phone, '')),
    extensions.crypt(v_pin, extensions.gen_salt('bf', 10)),
    true,
    p_device_id
  )
  ON CONFLICT (business_id, staff_code) DO UPDATE SET
    name = EXCLUDED.name,
    phone = EXCLUDED.phone,
    pin_hash = EXCLUDED.pin_hash,
    is_active = true,
    device_id = EXCLUDED.device_id
  RETURNING id INTO v_id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_id,
    'staffCode', v_code
  );
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_staff_with_pin(uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_staff_with_pin(uuid, text, text, text, text, text) TO authenticated;
