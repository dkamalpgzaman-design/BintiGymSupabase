/**
 * Migration Parity Verification Script
 *
 * Compares row counts and revenue/expense financial totals between
 * a Firestore JSON backup (`migration-backup/latest.json`) and live Supabase tables.
 * Exits with code 1 if any mismatch is found.
 *
 * Usage:
 *   SUPABASE_URL=https://xxx.supabase.co \
 *   SUPABASE_SERVICE_ROLE_KEY=eyJ... \
 *   node scripts/verify-migration.mjs [migration-backup/latest.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

async function fetchAllNumericAmounts(supabase, table, businessId) {
  let sum = 0;
  let count = 0;
  let page = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from(table)
      .select('amount')
      .eq('business_id', businessId)
      .range(page * pageSize, (page + 1) * pageSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    for (const row of data) {
      sum += Number(row.amount) || 0;
      count++;
    }
    if (data.length < pageSize) break;
    page++;
  }
  return { count, sum };
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  }

  const inputPath = path.resolve(process.cwd(), process.argv[2] || 'migration-backup/latest.json');
  const backup = JSON.parse(fs.readFileSync(inputPath, 'utf8'));

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let hasError = false;

  const { count: sbMembersCount, error: mErr } = await supabase
    .from('members')
    .select('id', { count: 'exact', head: true });
  if (mErr) throw mErr;

  const expectedMembers = (backup.members || []).length;
  console.log(`Members: backup=${expectedMembers}, supabase=${sbMembersCount}`);
  if ((sbMembersCount || 0) < expectedMembers) {
    console.error(`MISMATCH: members count lower in Supabase`);
    hasError = true;
  }

  for (const biz of backup.businesses || []) {
    const slug = (biz.slug || biz.id).trim().toLowerCase().replace(/[^a-z0-9]/g, '_');
    const { data: sbBiz, error: bErr } = await supabase
      .from('businesses')
      .select('id, name')
      .eq('slug', slug)
      .maybeSingle();
    if (bErr) throw bErr;
    if (!sbBiz) {
      console.error(`MISMATCH: branch "${slug}" missing in Supabase`);
      hasError = true;
      continue;
    }

    const [{ count: attCount }, salesAgg, expAgg] = await Promise.all([
      supabase.from('attendance').select('id', { count: 'exact', head: true }).eq('business_id', sbBiz.id),
      fetchAllNumericAmounts(supabase, 'sales', sbBiz.id),
      fetchAllNumericAmounts(supabase, 'expenses', sbBiz.id),
    ]);

    const expSalesSum = (biz.sales || []).reduce((acc, s) => acc + Math.max(0, Number(s.amount) || 0), 0);
    const expExpenseSum = (biz.expenses || []).reduce((acc, e) => acc + Math.max(0, Number(e.amount) || 0), 0);

    console.log(`Branch "${sbBiz.name}" (${slug}):`);
    console.log(`  Attendance: backup=${(biz.attendance || []).length}, supabase=${attCount}`);
    console.log(`  Sales rows: backup=${(biz.sales || []).length}, supabase=${salesAgg.count}`);
    console.log(`  Sales sum : backup=$${expSalesSum.toFixed(2)}, supabase=$${salesAgg.sum.toFixed(2)}`);
    console.log(`  Exp rows  : backup=${(biz.expenses || []).length}, supabase=${expAgg.count}`);
    console.log(`  Exp sum   : backup=$${expExpenseSum.toFixed(2)}, supabase=$${expAgg.sum.toFixed(2)}`);

    if (
      (attCount || 0) !== (biz.attendance || []).length ||
      salesAgg.count !== (biz.sales || []).length ||
      expAgg.count !== (biz.expenses || []).length ||
      Math.abs(salesAgg.sum - expSalesSum) > 0.05 ||
      Math.abs(expAgg.sum - expExpenseSum) > 0.05
    ) {
      console.error(`MISMATCH detected for branch "${sbBiz.name}"`);
      hasError = true;
    }
  }

  if (hasError) {
    process.exit(1);
  }
  console.log('VERIFICATION PASSED: All counts and financial sums match.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
