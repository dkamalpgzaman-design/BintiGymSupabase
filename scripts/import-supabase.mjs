/**
 * Idempotent Firestore-Backup -> Supabase PostgreSQL Importer
 *
 * Uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY strictly server-side.
 * Imports branches (with bcrypt-hashed PINs via migration_upsert_business_with_pins),
 * universal members, staff, shifts, attendance, sales, and expenses.
 *
 * Usage:
 *   SUPABASE_URL=https://xxx.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=eyJ... \
 *   node scripts/import-supabase.mjs [migration-backup/latest.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

function normalizePhone(phone = '') {
  const digits = String(phone).trim().replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('673') && digits.length > 3) return digits.slice(3);
  if (digits.startsWith('0') && digits.length > 1) return digits.slice(1);
  return digits;
}

function toIsoTimestamp(val) {
  if (!val) return new Date().toISOString();
  if (typeof val === 'string') {
    const d = new Date(val);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof val === 'number') {
    return new Date(val).toISOString();
  }
  return new Date().toISOString();
}

function toDateOnly(val) {
  if (!val) return null;
  const str = String(val).trim();
  const match = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (match) return match[1];
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) return d.toISOString().split('T')[0];
  return null;
}

async function insertInChunks(supabase, table, rows, chunkSize = 200) {
  let count = 0;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error } = await supabase.from(table).insert(chunk);
    if (error) {
      throw new Error(`Failed inserting into ${table} at offset ${i}: ${error.message}`);
    }
    count += chunk.length;
  }
  return count;
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  }

  const inputPath = path.resolve(process.cwd(), process.argv[2] || 'migration-backup/latest.json');
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Backup file not found: ${inputPath}`);
  }
  const backup = JSON.parse(fs.readFileSync(inputPath, 'utf8'));

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const branchLookup = new Map();
  let orgId = null;

  // 1. Businesses & integrations (pins hashed via pgcrypto on Postgres)
  for (const biz of backup.businesses || []) {
    const slug = (biz.slug || biz.id || 'binti_gym').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
    const name = (biz.name || slug).trim();

    const { data, error } = await supabase.rpc('migration_upsert_business_with_pins', {
      p_organization_slug: 'binti_gym_org',
      p_organization_name: 'Binti Gym Network',
      p_slug: slug,
      p_name: name,
      p_available_stores: Array.isArray(biz.availableStores) && biz.availableStores.length > 0 ? biz.availableStores : [name],
      p_pin: biz.pin ? String(biz.pin) : null,
      p_staff_pin: biz.staffPin ? String(biz.staffPin) : null,
      p_spreadsheet_id: biz.spreadsheet?.spreadsheetId || null,
      p_spreadsheet_url: biz.spreadsheet?.spreadsheetUrl || null,
      p_spreadsheet_title: biz.spreadsheet?.title || null,
      p_webhook_url: biz.appsScriptWebhookUrl || null,
    });
    if (error) {
      throw new Error(`Business import failed for ${name}: ${error.message}`);
    }
    orgId = data.organization_id;
    branchLookup.set(slug, { businessId: data.business_id, name });
    branchLookup.set(name.toLowerCase(), { businessId: data.business_id, name });
    console.log(`Imported branch: ${name} -> ${data.business_id}`);
  }

  if (!orgId) {
    const { data: orgRow, error: orgErr } = await supabase
      .from('organizations')
      .upsert({ slug: 'binti_gym_org', name: 'Binti Gym Network' }, { onConflict: 'slug' })
      .select('id')
      .single();
    if (orgErr) throw orgErr;
    orgId = orgRow.id;
  }

  // 2. Universal Members Directory
  const memberCodeToUuid = new Map();
  const memberRows = [];
  for (const m of backup.members || []) {
    const memberCode = String(m.memberId || m.id || '').trim() || `MEM-${Math.floor(100000 + Math.random() * 900000)}`;
    const regStore = (m.registeredStore || '').trim();
    const regMatch = branchLookup.get(regStore.toLowerCase()) || branchLookup.get(regStore.toLowerCase().replace(/[^a-z0-9]/g, '_'));
    memberRows.push({
      organization_id: orgId,
      member_code: memberCode,
      name: (m.name || 'Unnamed Member').trim(),
      phone: (m.phone || '').trim(),
      phone_normalized: normalizePhone(m.phone || ''),
      plan: (m.plan || 'Standard Monthly').trim(),
      start_date: toDateOnly(m.startDate) || toDateOnly(m.createTime) || new Date().toISOString().split('T')[0],
      end_date: toDateOnly(m.endDate),
      price: Math.max(0, Number(m.price) || 0),
      registered_business_id: regMatch?.businessId || null,
      registered_store_name: regStore || null,
    });
  }

  for (let i = 0; i < memberRows.length; i += 200) {
    const chunk = memberRows.slice(i, i + 200);
    const { data, error } = await supabase
      .from('members')
      .upsert(chunk, { onConflict: 'organization_id,member_code' })
      .select('id, member_code');
    if (error) throw new Error(`Members import failed: ${error.message}`);
    for (const row of data || []) {
      memberCodeToUuid.set(row.member_code.toLowerCase(), row.id);
    }
  }
  console.log(`Imported ${memberRows.length} universal members.`);

  // 3. Per-branch Staff, Shifts, Attendance, Sales, Expenses
  for (const biz of backup.businesses || []) {
    const slug = (biz.slug || biz.id || 'binti_gym').trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
    const target = branchLookup.get(slug);
    if (!target) continue;
    const { businessId, name } = target;

    // Staff
    for (const s of biz.staff || []) {
      const staffCode = String(s.id || `STF-${Math.floor(100 + Math.random() * 900)}`).trim();
      const { error } = await supabase.rpc('migration_upsert_staff_with_pin', {
        p_business_id: businessId,
        p_staff_code: staffCode,
        p_name: s.name || 'Staff Member',
        p_phone: s.phone || '',
        p_pin: s.pin ? String(s.pin) : '',
        p_registered_at: toIsoTimestamp(s.registeredAt || s.createTime),
      });
      if (error) throw new Error(`Staff import failed (${name}): ${error.message}`);
    }

    // Clear existing operational logs ONLY if target branch was previously empty or re-running clean import
    // Check existing count first to avoid duplicate rows on accidental re-run
    const [{ count: existingSales }, { count: existingExp }, { count: existingAtt }] = await Promise.all([
      supabase.from('sales').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
      supabase.from('expenses').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
      supabase.from('attendance').select('id', { count: 'exact', head: true }).eq('business_id', businessId),
    ]);

    if ((existingSales || 0) > 0 || (existingExp || 0) > 0 || (existingAtt || 0) > 0) {
      console.log(
        `Skipping transactional logs for "${name}" because Supabase already contains (${existingSales} sales, ${existingExp} expenses, ${existingAtt} attendance).`
      );
      continue;
    }

    // Shifts
    const shiftRows = (biz.shifts || []).map((sh) => ({
      business_id: businessId,
      shift_code: String(sh.id || `shift-${sh.startTimestamp || Date.now()}`),
      staff_name: sh.staffName || 'Duty Staff',
      shift_title: sh.shiftTitle || 'Duty Shift',
      start_time: sh.startTime || '',
      start_timestamp: Number(sh.startTimestamp) || Date.now(),
      starting_float: Math.max(0, Number(sh.startingFloat) || 0),
      status: sh.status === 'active' || sh.id === 'active_shift' ? 'active' : 'closed',
      notes: sh.notes || '',
    }));
    // Enforce at most 1 active shift per branch
    let seenActive = false;
    for (const sr of shiftRows) {
      if (sr.status === 'active') {
        if (seenActive) sr.status = 'closed';
        seenActive = true;
      }
    }
    if (shiftRows.length > 0) {
      const { error } = await supabase.from('shifts').upsert(shiftRows, { onConflict: 'business_id,shift_code' });
      if (error) throw new Error(`Shifts import failed (${name}): ${error.message}`);
    }

    // Attendance
    const attRows = (biz.attendance || []).map((a) => {
      const code = a.memberId ? String(a.memberId).trim() : null;
      return {
        business_id: businessId,
        organization_id: orgId,
        member_id: code ? memberCodeToUuid.get(code.toLowerCase()) || null : null,
        member_code: code,
        name: (a.name || 'Guest').trim(),
        phone: (a.phone || '-').trim(),
        plan: (a.plan || 'Standard Monthly').trim(),
        status: (a.status || 'Active').trim(),
        occurred_at: toIsoTimestamp(a.timestamp || a.createdAt || a.createTime),
      };
    });
    await insertInChunks(supabase, 'attendance', attRows);

    // Sales
    const salesRows = (biz.sales || []).map((s) => ({
      business_id: businessId,
      occurred_at: toIsoTimestamp(s.timestamp || s.createdAt || s.createTime),
      category: (s.category || 'General').trim(),
      customer: (s.customer || '').trim(),
      phone: (s.phone || '').trim(),
      item_name: s.itemName || null,
      qty: Math.max(1, Number(s.qty) || 1),
      class_name: s.className || null,
      client_name: s.clientName || null,
      trainer_name: s.trainerName || null,
      sessions: s.sessions ? String(s.sessions) : null,
      payment_method: (s.paymentMethod || s.payment || 'Cash').trim(),
      amount: Math.max(0, Number(s.amount) || 0),
      staff_name: (s.staff || 'Duty Staff').trim(),
    }));
    await insertInChunks(supabase, 'sales', salesRows);

    // Expenses
    const expRows = (biz.expenses || []).map((e) => ({
      business_id: businessId,
      occurred_at: toIsoTimestamp(e.timestamp || e.createdAt || e.createTime),
      category: (e.category || 'General').trim(),
      description: (e.description || '').trim(),
      trainer_name: e.trainerName || null,
      payment_method: (e.paymentMethod || e.payment || 'Cash').trim(),
      amount: Math.max(0, Number(e.amount) || 0),
      staff_name: (e.staff || 'Duty Staff').trim(),
    }));
    await insertInChunks(supabase, 'expenses', expRows);

    console.log(
      `Imported branch "${name}": ${attRows.length} attendance, ${salesRows.length} sales, ${expRows.length} expenses.`
    );
  }

  console.log('Supabase import finished cleanly.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
