/**
 * The pending-work reminder: what it counts (checked against the Dashboard's own rules) and when it shows.
 * Run: npm run db:test:overdue-reminder   (use a throwaway database: it writes sample data)
 */
import { rm, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import pg from 'pg';
import dotenv from 'dotenv';
import { countPendingWork, isReminderTime, pendingWork, takeReminder } from '../../server/src/lib/overdueReminder.mjs';
import { loadDashboardWorkspace } from '../../server/src/lib/dashboardWorkspace.mjs';

dotenv.config();
// The Dashboard receives dates as JSON, which keeps the day only on a UTC server (as both sites are).
process.env.TZ = 'UTC';
if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL — skipping overdue-reminder tests');
  process.exit(0);
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const stamp = `${Date.now()}`.slice(-7);
let passed = 0;
function equal(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  passed += 1;
}

const ist = (iso) => new Date(`${iso}+05:30`);
equal(isReminderTime(ist('2026-12-02T09:59:00')), false, 'before 10 am');
equal(isReminderTime(ist('2026-12-02T10:00:00')), true, '10 am');
equal(isReminderTime(ist('2026-12-02T19:00:00')), true, '7 pm');
equal(isReminderTime(ist('2026-12-02T19:01:00')), false, 'after 7 pm');
equal(isReminderTime(ist('2026-12-05T12:00:00')), true, 'Saturday');
equal(isReminderTime(ist('2026-12-06T12:00:00')), false, 'Sunday');

const addUser = async (role, tag) => (await q('INSERT INTO users (email, full_name, role) VALUES ($1,$2,$3) RETURNING id, role',
  [`rem-${tag}-${stamp}@example.test`, `Rem ${tag}`, role]))[0];
const manager = await addUser('senior_manager', 'sm');
const other = await addUser('campaign_manager', 'cm');
const idle = await addUser('campaign_manager', 'idle');
const admin = await addUser('admin', 'ad');
const [brand] = await q('INSERT INTO brands (brand_name) VALUES ($1) RETURNING id', [`Rem ${stamp}`]);
const addCampaign = async (name, status) => (await q('INSERT INTO campaigns (campaign_name, brand_id, status) VALUES ($1,$2,$3) RETURNING id',
  [`${name} ${stamp}`, brand.id, status]))[0].id;
const active = await addCampaign('Rem active', 'active');
const finished = await addCampaign('Rem done', 'completed');
const [{ d: today }] = await q("SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS d");

let n = 0;
async function addWork({ campaign = active, owner = manager, status = 'in_conversation', followUp = null, visit = null, visited = null, deliverables = [] }) {
  n += 1;
  const [contact] = await q("INSERT INTO contacts (full_name, mobile_number, source) VALUES ($1,$2,'manual_entry') RETURNING id",
    [`Rem ${n} ${stamp}`, `+9194${stamp}${String(n).padStart(2, '0')}`]);
  const [e] = await q(`INSERT INTO engagements (contact_id, campaign_id, assigned_manager, conversation_status, next_follow_up_date, visit_date, last_contact_date, visit_completed_date)
    VALUES ($1,$2,$3,$4, $6::date + $5::int, $6::date + $7::int, $6::date, $6::date + $8::int) RETURNING id`,
    [contact.id, campaign, owner.id, status, followUp, today, visit, visited]);
  for (const d of deliverables) {
    await q(`INSERT INTO deliverables (engagement_id, deliverable_type, quantity, status, due_date, content_link)
      VALUES ($1,'reel',1,$2, $4::date + $3::int, $5)`,
      [e.id, d.status ?? 'pending', d.due ?? null, today, d.link ?? null]);
  }
}

const scratch = await mkdtemp(path.join(os.tmpdir(), 'rem-'));
try {
  await addWork({ followUp: -3 }); // overdue, contacted today: counts
  await addWork({ followUp: 0 }); // due today: counts
  await addWork({ followUp: 2 }); // later
  await addWork({}); // no date
  await addWork({ status: 'dropped_not_interested', followUp: -3 });
  await addWork({ campaign: finished, followUp: -3 });
  await addWork({ owner: other, followUp: -3 });
  await addWork({ status: 'scheduled', followUp: 0, visit: 0 }); // visit today
  await addWork({ status: 'scheduled', followUp: -1, visit: 3 }); // overdue follow-up before a later visit
  // two deliverables due (overdue, today), one later, one with no date; the follow-up is not counted twice
  await addWork({ status: 'awaiting_final_deliverables', followUp: -2, deliverables: [{ due: -2 }, { due: 0 }, { due: 5 }, {}] });
  // posted with its link: nothing left, so the follow-up counts again
  await addWork({ followUp: -1, deliverables: [{ due: -2, status: 'posted', link: 'https://www.instagram.com/reel/x/' }] });
  await addWork({ status: 'dropped_not_interested', deliverables: [{ due: -2 }] });

  // no due date: counts from 3 days after the visit
  await addWork({ status: 'awaiting_final_deliverables', visited: -3, deliverables: [{}] });
  await addWork({ status: 'awaiting_final_deliverables', visited: -10, deliverables: [{}, { due: 4 }] });
  await addWork({ status: 'awaiting_final_deliverables', visited: -2, deliverables: [{}] });

  const counts = await countPendingWork(pool, manager.id);
  equal(counts, { followUps: 4, deliverables: 4 }, 'counts');

  // Same data through the Dashboard's own code.
  const bundle = path.join(scratch, 'dashboard.mjs');
  await build({ entryPoints: ['web/src/lib/dashboardData.js'], bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', outfile: bundle, logLevel: 'error' });
  const { buildDashboardFromEngagements } = await import(pathToFileURL(bundle).href);
  const workspace = JSON.parse(JSON.stringify(await loadDashboardWorkspace(pool, manager.id, manager.id, manager.role)));
  const byEngagement = workspace.deliverables_by_engagement ?? workspace.deliverablesByEngagement ?? workspace.deliverables;
  const dashboard = buildDashboardFromEngagements({ engagements: workspace.engagements, campaigns: workspace.campaigns, getDeliverables: (id) => byEngagement[id] ?? [], today });
  const day = (value) => (value ? new Date(value).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : null);
  const threeDaysAgo = (await q('SELECT ($1::date - 3)::text AS d', [today]))[0].d;
  // Of the Dashboard's pending deliverables: those due by today, or undated with a visit 3 or more days ago.
  const dueRows = dashboard.pendingDeliverables.filter((r) => (r.deliverable.due_date
    ? day(r.deliverable.due_date) <= today
    : Boolean(r.engagement.visit_completed_date) && day(r.engagement.visit_completed_date) <= threeDaysAgo));
  equal({ followUps: dashboard.todaysTasks.length, deliverables: dueRows.length }, counts, 'matches the Dashboard');

  equal((await pendingWork(pool, manager)).message, '4 follow-ups and 4 deliverables pending', 'bar message');
  equal((await pendingWork(pool, idle)).message, null, 'no bar when nothing is pending');
  equal((await pendingWork(pool, admin)).message, null, 'no bar for admins');
  const noon = ist('2026-12-02T12:00:00');
  const later = (hours) => new Date(noon.getTime() + hours * 3600000);
  equal(await takeReminder(pool, admin, noon), null, 'admins get none');
  equal(await takeReminder(pool, idle, noon), null, 'nothing pending, nothing shown');
  equal(await takeReminder(pool, manager, ist('2026-12-06T12:00:00')), null, 'none on Sunday');
  const both = await Promise.all([takeReminder(pool, manager, noon), takeReminder(pool, manager, noon)]);
  equal(both.filter(Boolean).length, 1, 'two tabs at once: one reminder');
  equal(both.find(Boolean).message, '4 follow-ups and 4 deliverables pending', 'message');
  equal(await takeReminder(pool, manager, later(2.9)), null, 'waits 3 hours');
  equal(Boolean(await takeReminder(pool, manager, later(3))), true, 'repeats while pending');
  equal((await takeReminder(pool, other, noon)).message, '1 follow-up pending', 'campaign manager');
  await q('UPDATE engagements SET next_follow_up_date = $2::date + 4 WHERE assigned_manager = $1', [other.id, today]);
  equal(await takeReminder(pool, other, later(4)), null, 'stops once marked');
  console.log(`PASS overdue-reminder (${passed} checks)`);
} finally {
  await rm(scratch, { recursive: true, force: true });
  const ids = [manager.id, other.id, idle.id, admin.id];
  await q('DELETE FROM deliverables WHERE engagement_id IN (SELECT id FROM engagements WHERE campaign_id = ANY($1))', [[active, finished]]);
  await q('DELETE FROM engagements WHERE campaign_id = ANY($1)', [[active, finished]]);
  await q('DELETE FROM campaigns WHERE id = ANY($1)', [[active, finished]]);
  await q('UPDATE users SET is_active = false WHERE id = ANY($1)', [ids]);
  await pool.end();
}
