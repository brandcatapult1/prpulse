/**
 * Rules for editing a campaign (server side).
 * Run: npm run db:test:campaign-edit-rules   (use a throwaway database: it writes sample data)
 */
import pg from 'pg';
import dotenv from 'dotenv';
import { ensureCampaignCycles } from '../../server/src/lib/campaignCycles.mjs';
import { applyCampaignPatch, loadCampaignDetail } from '../../server/src/lib/campaignDetail.mjs';

dotenv.config();
if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL — skipping campaign-edit-rules tests');
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const stamp = `${Date.now()}`.slice(-7);
let seq = 0;
let passed = 0;
function equal(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  passed += 1;
}

const users = {};
for (const role of ['admin', 'senior_manager', 'campaign_manager']) {
  [users[role]] = await q('INSERT INTO users (email, full_name, role) VALUES ($1,$2,$3) RETURNING *',
    [`edit-${role}-${stamp}@example.test`, `Edit ${role}`, role]);
}
const { admin, senior_manager: senior, campaign_manager: manager } = users;
const brands = [];
for (const name of ['A', 'B']) {
  brands.push((await q('INSERT INTO brands (brand_name) VALUES ($1) RETURNING id', [`Edit ${name} ${stamp}`]))[0].id);
}

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
const patch = (c, body, actor = admin) => tx((cl) => applyCampaignPatch(cl, c.id, body, actor));
async function refused(c, body, actor, pattern, message) {
  const before = await snapshot(c);
  try {
    await patch(c, body, actor);
  } catch (err) {
    equal(pattern.test(err.message), true, `${message} (message: ${err.message})`);
    equal(await snapshot(c), before, `${message}: nothing changed`);
    return;
  }
  throw new Error(`${message}: expected it to be refused`);
}
const cycles = async (c) => (await q(
  `SELECT cycle_number n, cycle_start::text s, cycle_end::text e, target t, completed_collaborations d
   FROM campaign_cycles WHERE campaign_id = $1 ORDER BY 1`, [c.id])).map((r) => [r.s, r.e, r.t, r.d]);
const row = async (c) => (await q(
  `SELECT campaign_name, brand_id, campaign_type, start_date::text, end_date::text, term_months, target_collaborations, status::text
   FROM campaigns WHERE id = $1`, [c.id]))[0];
const snapshot = async (c) => [await row(c), await cycles(c)];

async function campaign({ type = 'project', start = '2026-11-01', end = '2026-11-30', months = null, target = 5 }) {
  const [c] = await q(
    `INSERT INTO campaigns (campaign_name, brand_id, campaign_type, start_date, end_date, term_months, target_collaborations, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'active') RETURNING id`,
    [`Edit ${stamp}-${++seq}`, brands[0], type, start, type === 'project' ? end : null, months, target]);
  await tx((cl) => ensureCampaignCycles(cl, { id: c.id, campaign_type: type, start_date: start, end_date: end, term_months: months, target_collaborations: target }));
  await q('INSERT INTO campaign_managers (campaign_id, user_id) VALUES ($1,$2)', [c.id, manager.id]);
  return c;
}

async function creator(c, { visit = null, due = null, completedAt = null } = {}) {
  const [contact] = await q("INSERT INTO contacts (full_name, mobile_number, source) VALUES ($1,$2,'manual_entry') RETURNING id",
    [`Edit Creator ${stamp}-${++seq}`, `+9196${stamp}${String(seq).padStart(2, '0')}`]);
  const [e] = await q(
    `INSERT INTO engagements (contact_id, campaign_id, assigned_manager, conversation_status, visit_completed_date, primary_collaboration_reason)
     VALUES ($1,$2,$3,'awaiting_final_deliverables',$4,(enum_range(NULL::collaboration_reason))[1]) RETURNING id`,
    [contact.id, c.id, manager.id, visit]);
  if (due || completedAt) {
    await q(`INSERT INTO deliverables (engagement_id, deliverable_type, status, content_link, posted_quantity, due_date)
             VALUES ($1,'reel',$2,$3,$4,$5)`,
    [e.id, completedAt ? 'posted' : 'pending', completedAt ? 'https://instagram.com/reel/x' : null, completedAt ? 1 : 0, due]);
  }
  if (completedAt) {
    await q("UPDATE engagements SET conversation_status='collaboration_complete', completed_at=$2 WHERE id=$1", [e.id, completedAt]);
  }
  return e;
}

try {
  // 1 & 2: every status is editable; name, status, target by an assigned campaign manager; unchanged dates are ignored
  const a = await campaign({});
  await patch(a, { campaign_name: 'Renamed', status: 'paused', target_collaborations: 8 }, manager);
  equal([(await row(a)).campaign_name, (await row(a)).status, (await row(a)).target_collaborations], ['Renamed', 'paused', 8], 'campaign manager edits name, status, target');
  await patch(a, { status: 'active', brand_id: brands[0], campaign_type: 'project', start_date: '2026-11-01', end_date: '2026-11-30' }, manager);
  equal((await row(a)).status, 'active', 'resending unchanged brand/type/dates is not an edit');

  // 7: only Admins and Senior Managers change brand, type or dates
  for (const body of [{ brand_id: brands[1] }, { campaign_type: 'monthly', term_months: 2 }, { start_date: '2026-11-05' }, { end_date: '2026-12-15' }]) {
    await refused(a, body, manager, /Only Admins and Senior Managers/, `campaign manager blocked: ${Object.keys(body)[0]}`);
  }

  // 5: brand and type before any creator
  await patch(a, { brand_id: brands[1] }, senior);
  equal((await row(a)).brand_id, brands[1], 'brand changed with no creators');
  await refused(a, { campaign_type: 'monthly', term_months: 3 }, senior, /Only admins can change a campaign to monthly/, 'to monthly needs Admin');
  await patch(a, { campaign_type: 'monthly', term_months: 3 }, admin);
  equal(await cycles(a), [['2026-11-01', '2026-12-01', 8, 0], ['2026-12-01', '2027-01-01', 8, 0], ['2027-01-01', '2027-02-01', 8, 0]], 'type change rebuilds cycles');
  await patch(a, { campaign_type: 'project', end_date: '2026-12-10' }, senior);
  equal([(await row(a)).term_months, await cycles(a)], [null, [['2026-11-01', '2026-12-11', 8, 0]]], 'back to a one-time project');
  const b = await campaign({});
  await creator(b);
  await refused(b, { brand_id: brands[1] }, admin, /before any creator/, 'brand locked once a creator is added');
  await refused(b, { campaign_type: 'monthly', term_months: 2 }, senior, /Only (an Admin can change the campaign type|admins can change a campaign to monthly)/i, 'type locked for others once a creator is added');
  await patch(b, { campaign_type: 'monthly', term_months: 2 }, admin);
  equal(await cycles(b), [['2026-11-01', '2026-12-01', 5, 0], ['2026-12-01', '2027-01-01', 5, 0]], 'Admin changes type with creators');
  const mm = await campaign({ type: 'monthly', months: 2 });
  await creator(mm);
  await refused(mm, { campaign_type: 'project', end_date: '2026-12-20' }, senior, /Only an Admin can change the campaign type/, 'senior blocked: monthly to project with creators');
  const counting = await campaign({ type: 'monthly', months: 3 });
  await creator(counting, { visit: '2026-12-10', completedAt: '2026-12-12T10:00:00+05:30' });
  equal((await cycles(counting)).map((x) => x[3]), [0, 1, 0], 'counted in December before the change');
  await patch(counting, { campaign_type: 'project', end_date: '2026-12-31' }, admin);
  equal(await cycles(counting), [['2026-11-01', '2027-01-01', 5, 1]], 'Admin changes type after a count: rebuilt and recounted');
  await patch(counting, { campaign_type: 'monthly', term_months: 3 }, admin);
  equal((await cycles(counting)).map((x) => x[3]), [0, 1, 0], 'and back again: counted in December');
  await refused(counting, { start_date: '2026-11-05' }, admin, /start date cannot be changed/, 'start date stays locked');

  // 3: start date only before any counted collaboration; cycles rebuilt, per-cycle targets kept
  const m = await campaign({ type: 'monthly', months: 3 });
  await q('UPDATE campaign_cycles SET target = 9 WHERE campaign_id = $1 AND cycle_number = 3', [m.id]);
  await creator(m, { visit: '2026-11-10' });
  await patch(m, { start_date: '2026-11-15' }, senior);
  equal(await cycles(m), [['2026-11-15', '2026-12-15', 5, 0], ['2026-12-15', '2027-01-15', 5, 0], ['2027-01-15', '2027-02-15', 9, 0]], 'start date change rebuilds cycles');
  const done = await campaign({});
  const counted = await creator(done, { visit: '2026-11-10', completedAt: '2026-11-12T10:00:00+05:30' });
  await refused(done, { start_date: '2026-11-05' }, admin, /start date cannot be changed/, 'start locked after a completion');
  await q("UPDATE engagements SET conversation_status='awaiting_final_deliverables' WHERE id=$1", [counted.id]);
  await refused(done, { start_date: '2026-11-05' }, admin, /start date cannot be changed/, 'start stays locked after reopen');

  // 4: project end date: extend freely; shorten only if nothing falls after it
  await patch(done, { end_date: '2026-12-20' }, senior);
  equal((await cycles(done)).map((x) => x[1]), ['2026-12-21'], 'extending moves the cycle end');
  await patch(done, { end_date: '2026-11-25' }, senior);
  equal((await cycles(done)).map((x) => x[1]), ['2026-11-26'], 'shortening is allowed when nothing is after it');
  await refused(done, { end_date: '2026-11-11' }, admin, /1 completed collaboration/, 'cannot cut off a completion');
  const v = await campaign({});
  await creator(v, { visit: '2026-11-28' });
  await refused(v, { end_date: '2026-11-27' }, admin, /1 visit/, 'cannot cut off a visit');
  await patch(v, { end_date: '2026-11-28' }, admin);
  equal((await row(v)).end_date, '2026-11-28', 'the visit day itself may be the last day');
  const d = await campaign({});
  await creator(d, { due: '2026-11-29' });
  await refused(d, { end_date: '2026-11-20' }, admin, /1 deliverable date/, 'cannot cut off a deliverable date');
  await refused(d, { end_date: '2026-10-01' }, admin, /on or after start date/, 'end before start refused');

  // 6: number of months: Admin only, protects later work
  const r = await campaign({ type: 'monthly', months: 4 });
  await refused(r, { term_months: 5 }, senior, /Only admins can change the number of months/, 'months Admin only');
  await creator(r, { visit: '2027-01-10' });
  await refused(r, { term_months: 2 }, admin, /1 visit/, 'cannot remove a month with a visit');
  await patch(r, { term_months: 3 }, admin);
  equal((await cycles(r)).length, 3, 'unused month removed');
  await patch(r, { term_months: 5 }, admin);
  equal((await cycles(r)).length, 5, 'months extended');
  const rc = await campaign({ type: 'monthly', months: 3 });
  await creator(rc, { completedAt: '2027-01-05T10:00:00+05:30' });
  await refused(rc, { term_months: 2 }, admin, /Cannot|completed/, 'cannot remove a month with a completion');

  // form data
  const detail = await tx((cl) => loadCampaignDetail(cl, done.id));
  equal([detail.start_date, detail.end_date, detail.edit_state], ['2026-11-01', '2026-11-25', { creator_count: 1, counted_count: 1 }], 'saved dates and lock facts reach the form');

  console.log(`PASS campaign-edit-rules (${passed} checks)`);
} catch (err) {
  console.error('FAIL campaign-edit-rules:', err.message);
  process.exitCode = 1;
} finally {
  await q('DELETE FROM campaigns WHERE campaign_name LIKE $1 OR brand_id = ANY($2::uuid[])', [`Edit ${stamp}-%`, brands]);
  await q('DELETE FROM contacts WHERE full_name LIKE $1', [`Edit Creator ${stamp}-%`]);
  await q('DELETE FROM brands WHERE id = ANY($1::uuid[])', [brands]);
  await q('DELETE FROM users WHERE id = ANY($1::uuid[])', [[admin.id, senior.id, manager.id]]);
  await pool.end();
}
