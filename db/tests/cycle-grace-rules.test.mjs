/**
 * The 4-day cycle rule (migration 039) and the reports that read it.
 * Run: npm run db:test:cycle-grace-rules   (use a throwaway database: it writes sample data)
 */
import pg from 'pg';
import dotenv from 'dotenv';
import { ensureCampaignCycles } from '../../server/src/lib/campaignCycles.mjs';
import { loadCycleReport } from '../../server/src/lib/cycleReport.mjs';
import { loadCampaignCreatorDeliverables, loadPrProgressRows, loadPrProgressTeamRows } from '../../server/src/lib/prProgress.mjs';
import { applyCampaignPatch } from '../../server/src/lib/campaignDetail.mjs';
import { rollCampaignProgress } from '../../server/src/lib/backgroundJobs.mjs';
import { todayIst } from '../../server/src/lib/constants.mjs';

dotenv.config();

let passed = 0;
function equal(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
  passed += 1;
}

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL — skipping cycle-grace-rules tests');
  process.exit(0);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const stamp = `${Date.now()}`.slice(-7);
let seq = 0;

const [admin] = await q(
  "INSERT INTO users (email, full_name, role) VALUES ($1, 'Rule Admin', 'admin') RETURNING *",
  [`rules-${stamp}@example.test`],
);
const [manager] = await q(
  "INSERT INTO users (email, full_name, role) VALUES ($1, 'Rule Manager', 'campaign_manager') RETURNING *",
  [`rules-cm-${stamp}@example.test`],
);
const [brand] = await q('INSERT INTO brands (brand_name) VALUES ($1) RETURNING id', [`Rules ${stamp}`]);

async function withClient(fn) {
  const client = await pool.connect();
  try { return await fn(client); } finally { client.release(); }
}

async function campaign({ type = 'monthly', start, end = null, months = null, target = 5, status = 'active' }) {
  const [c] = await q(
    `INSERT INTO campaigns (campaign_name, brand_id, campaign_type, start_date, end_date, term_months, target_collaborations, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [`Rules ${stamp}-${++seq}`, brand.id, type, start, end, months, target, status],
  );
  await withClient((cl) => ensureCampaignCycles(cl, { ...c, start_date: start, end_date: end }));
  await q('INSERT INTO campaign_managers (campaign_id, user_id) VALUES ($1,$2)', [c.id, manager.id]);
  return c;
}

/** A creator awaiting final deliverables, with one reel. */
async function booking(c, { visit = null, posted = true, due = null } = {}) {
  const [contact] = await q(
    "INSERT INTO contacts (full_name, mobile_number, source) VALUES ($1,$2,'manual_entry') RETURNING id",
    [`Rule Creator ${stamp}-${++seq}`, `+9197${stamp}${String(seq).padStart(2, '0')}`],
  );
  const [e] = await q(
    `INSERT INTO engagements (contact_id, campaign_id, assigned_manager, conversation_status, visit_completed_date, primary_collaboration_reason)
     VALUES ($1,$2,$3,'awaiting_final_deliverables',$4,(enum_range(NULL::collaboration_reason))[1]) RETURNING *`,
    [contact.id, c.id, manager.id, visit],
  );
  await q(
    `INSERT INTO deliverables (engagement_id, deliverable_type, status, content_link, posted_quantity, due_date)
     VALUES ($1,'reel',$2,$3,$4,$5)`,
    [e.id, posted ? 'posted' : 'pending', posted ? 'https://instagram.com/reel/x' : null, posted ? 1 : 0, due],
  );
  return e;
}

/** Complete with a chosen finish time (India time). */
const finish = (e, at) => q(
  "UPDATE engagements SET conversation_status = 'collaboration_complete', completed_at = $2::timestamptz WHERE id = $1",
  [e.id, `${at}+05:30`],
);

async function counted(c, e) {
  const rows = await q('SELECT cycle_number, note FROM fn_campaign_counted_cycles($1) WHERE engagement_id = $2', [c.id, e.id]);
  return rows[0] ? [rows[0].cycle_number, rows[0].note] : null;
}
const cycles = (c) => q(
  'SELECT id, cycle_number, cycle_start::text, cycle_end::text, target, completed_collaborations AS done FROM campaign_cycles WHERE campaign_id = $1 ORDER BY cycle_number',
  [c.id],
);

try {
  // ---- Which cycle (Nov, Dec, Jan) ----
  const m = await campaign({ start: '2026-11-01', months: 3 });
  const cases = [
    ['November visit finished 3 Dec', '2026-11-28', '2026-12-03T10:00:00', [1, null]],
    ['visit 17 Nov, finished 30 Nov', '2026-11-17', '2026-11-30T18:00:00', [1, null]],
    ['visit 17 Nov, finished 4 Dec', '2026-11-17', '2026-12-04T18:00:00', [1, null]],
    ['4th day, 11:59 pm India time', '2026-11-30', '2026-12-04T23:59:00', [1, null]],
    ['just after the 4th day', '2026-11-30', '2026-12-05T00:00:00', [2, 'previous_cycle_visit']],
    ['much later counts when finished', '2026-11-28', '2027-01-10T10:00:00', [3, 'previous_cycle_visit']],
    ['December visit stays in December', '2026-12-02', '2026-12-03T10:00:00', [2, null]],
    ['earlier visit, campaign already over', '2026-11-28', '2027-02-10T10:00:00', [3, 'completed_late']],
    ['last cycle visit within 4 days', '2027-01-15', '2027-02-04T10:00:00', [3, null]],
    ['last cycle visit after 4 days', '2027-01-15', '2027-02-20T10:00:00', [3, 'completed_late']],
    ['no visit date: when finished', null, '2026-12-03T10:00:00', [2, null]],
  ];
  const made = [];
  for (const [label, visit, at, expected] of cases) {
    const e = await booking(m, { visit });
    await finish(e, at);
    equal(await counted(m, e), expected, label);
    made.push(e);
  }
  equal((await cycles(m)).map((c) => c.done), [4, 3, 4], 'stored cycle counts follow the rule');

  // ---- Reports read the same rule ----
  const [nov, dec] = await cycles(m);
  const novReport = await loadCycleReport(pool, nov.id);
  equal(novReport.stats.collaborations_complete, 4, 'cycle report count (Nov)');
  equal(novReport.hero.completed_collaborations, 4, 'cycle report progress (Nov)');
  equal(novReport.collaborations.length, 4, 'cycle report creator list (Nov)');
  const decReport = await loadCycleReport(pool, dec.id);
  equal(decReport.collaborations.filter((c) => c.cycle_note === 'previous_cycle_visit').length, 1, 'Dec report labels the previous-cycle visit');

  const details = await loadCampaignCreatorDeliverables(pool, m.id, null, null, null, nov.cycle_start, null, nov.cycle_end);
  equal(details.filter((d) => d.completed_in_cycle).length, 4, 'PR Progress creator details (Nov)');
  equal(Boolean(details.find((d) => d.completed_in_cycle)?.completed_on), true, 'actual completion date is returned');

  const team = await loadPrProgressTeamRows(pool, 1, 0, null);
  equal(team.find((r) => r.manager_name === 'Rule Manager')?.completed, 4, 'team report count (cycle 1)');

  // ---- Reopen keeps the original cycle, even with a new deliverable ----
  const first = made[0];
  await q("UPDATE engagements SET conversation_status = 'awaiting_final_deliverables' WHERE id = $1", [first.id]);
  equal(await counted(m, first), null, 'reopened does not count');
  await q(
    "INSERT INTO deliverables (engagement_id, deliverable_type, status, content_link, posted_quantity) VALUES ($1,'reel','posted','https://instagram.com/reel/y',1)",
    [first.id],
  );
  await q("UPDATE engagements SET conversation_status = 'collaboration_complete', visit_completed_date = '2026-12-20' WHERE id = $1", [first.id]);
  equal(await counted(m, first), [1, null], 'completed again returns to its original cycle');

  // ---- The app stamps the time and keeps the visit date ----
  const live = await booking(m, { visit: '2026-11-29' });
  await q("UPDATE engagements SET conversation_status = 'collaboration_complete' WHERE id = $1", [live.id]);
  const [stamped] = await q("SELECT completed_at IS NOT NULL AS has_time, report_visit_date::text AS visit FROM engagements WHERE id = $1", [live.id]);
  equal([stamped.has_time, stamped.visit], [true, '2026-11-29'], 'completion stamps time and visit date');

  // ---- Cycles that ended before 1 November keep the old rule ----
  const old = await campaign({ start: '2026-10-01', months: 4 });
  const oldVisit = await booking(old, { visit: '2026-10-30' });
  await finish(oldVisit, '2026-11-02T10:00:00');
  equal(await counted(old, oldVisit), [2, null], 'cycle ending 31 Oct: old rule (date finished)');
  const novVisit = await booking(old, { visit: '2026-11-30' });
  await finish(novVisit, '2026-12-03T10:00:00');
  equal(await counted(old, novVisit), [2, null], 'cycle ending 30 Nov uses the 4-day rule');
  const firstDay = await campaign({ start: '2026-10-02', months: 3 });
  const ends1 = await booking(firstDay, { visit: '2026-10-30' });
  await finish(ends1, '2026-11-05T10:00:00');
  equal(await counted(firstDay, ends1), [1, null], 'cycle ending 1 Nov uses the 4-day rule');

  // 28 October - 27 November: cut-off is 1 December, 11:59 pm India time
  const oddCycle = await campaign({ start: '2026-10-28', months: 3 });
  for (const [at, expected] of [
    ['2026-11-30T18:00:00', [1, null]],
    ['2026-12-01T23:59:00', [1, null]],
    ['2026-12-02T00:00:00', [2, 'previous_cycle_visit']],
  ]) {
    const e = await booking(oddCycle, { visit: '2026-11-17' });
    await finish(e, at);
    equal(await counted(oddCycle, e), expected, `visit 17 Nov in 28 Oct-27 Nov, finished ${at}`);
  }

  // 10 November - 9 December: cut-off is 13 December, 11:59 pm India time
  const tenth = await campaign({ start: '2026-11-10', months: 3 });
  for (const [visit, at, expected] of [
    ['2026-11-17', '2026-11-30T12:00:00', [1, null]],
    ['2026-12-08', '2026-12-13T23:59:00', [1, null]],
    ['2026-12-08', '2026-12-14T00:00:00', [2, 'previous_cycle_visit']],
    ['2026-12-10', '2026-12-12T12:00:00', [2, null]],
  ]) {
    const e = await booking(tenth, { visit });
    await finish(e, at);
    equal(await counted(tenth, e), expected, `10 Nov cycle: visit ${visit}, finished ${at}`);
  }

  // ---- Balance: moves only after the 4 days; by visit date, else due date ----
  const balance = async (visit, due, start, today) => (await q(
    'SELECT fn_unfinished_in_balance($1,$2,$3,now(),$4,$5) AS b', [m.id, visit, due, start, today],
  ))[0].b;
  equal(await balance('2026-11-28', '2026-12-10', '2026-12-01', '2026-12-04'), false, 'not in balance during the 4 days');
  equal(await balance('2026-11-28', '2026-12-10', '2026-12-01', '2026-12-05'), true, 'in balance from the 5th');
  equal(await balance('2027-01-20', null, '2027-01-01', '2027-03-01'), false, 'last cycle work stays in the last cycle');
  equal(await balance(null, '2026-11-20', '2026-12-01', '2026-12-02'), true, 'no visit date: due date rule unchanged');

  const open = await campaign({ start: '2026-11-01', months: 2 });
  await booking(open, { visit: '2026-11-25', posted: false });
  const [openNov] = await cycles(open);
  equal((await loadCycleReport(pool, openNov.id)).stats.deliverables_awaited, 1, 'undated item is awaited in its visit cycle');

  // ---- Target change: current and later cycles only ----
  const today = todayIst();
  const monthStart = (offset) => {
    const [y, mo] = today.split('-').map(Number);
    return new Date(Date.UTC(y, mo - 1 + offset, 1)).toISOString().slice(0, 10);
  };
  const t = await campaign({ start: monthStart(-1), months: 3 });
  await withClient((cl) => applyCampaignPatch(cl, t.id, { target_collaborations: 10 }, admin));
  equal((await cycles(t)).map((c) => c.target), [5, 10, 10], 'target change: current and later');
  await q('UPDATE campaign_cycles SET target = 7 WHERE campaign_id = $1 AND cycle_number = 2', [t.id]);
  await withClient((cl) => applyCampaignPatch(cl, t.id, { campaign_name: 'Renamed', target_collaborations: 10 }, admin));
  equal((await cycles(t)).map((c) => c.target), [5, 7, 10], 'resending the same target changes nothing');

  // ---- New cycle: campaign cards catch up ----
  await q('UPDATE campaigns SET completed_collaborations = 99 WHERE id = $1', [t.id]);
  equal((await rollCampaignProgress(pool)) >= 1, true, 'rollover updates a stale campaign');
  equal((await q('SELECT completed_collaborations AS n FROM campaigns WHERE id = $1', [t.id]))[0].n, 0, 'campaign shows its current cycle');
  equal(await rollCampaignProgress(pool), 0, 'second rollover changes nothing');

  // ---- Finished campaigns stay in PR Progress ----
  const day = (offset) => new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86400000).toISOString().slice(0, 10);
  const listed = async (c, back) => (await loadPrProgressRows(pool, null, null, null, null, null, back)).some((r) => r.id === c.id);
  const justEnded = await campaign({ type: 'project', start: day(-20), end: day(-1) });
  const justCompleted = await campaign({ type: 'project', start: day(-20), end: day(-1), status: 'completed' });
  const endedEarlier = await campaign({ type: 'project', start: day(-40), end: day(-10) });
  const longAgo = await campaign({ type: 'project', start: day(-90), end: day(-45), status: 'completed' });
  const emptyCompleted = await campaign({ start: monthStart(0), months: 3, status: 'completed' });
  equal([await listed(justEnded, 0), await listed(justEnded, 1)], [true, true], 'just ended: current and previous');
  equal([await listed(justCompleted, 0), await listed(justCompleted, 1)], [true, true], 'just ended and marked completed');
  equal([await listed(endedEarlier, 0), await listed(endedEarlier, 1)], [false, true], 'ended 10 days ago: previous only');
  equal([await listed(longAgo, 0), await listed(longAgo, 1)], [false, false], 'ended long ago: not listed');
  equal(await listed(emptyCompleted, 0), false, 'completed early with no work this cycle: not listed');

  console.log(`PASS cycle-grace-rules (${passed} checks)`);
} catch (err) {
  console.error('FAIL cycle-grace-rules:', err.message);
  process.exitCode = 1;
} finally {
  // Remove the sample data: other tests expect to count only their own rows.
  await q('DELETE FROM campaigns WHERE brand_id = $1', [brand.id]);
  await q("DELETE FROM contacts WHERE full_name LIKE $1", [`Rule Creator ${stamp}-%`]);
  await q('DELETE FROM brands WHERE id = $1', [brand.id]);
  await q('DELETE FROM users WHERE id = ANY($1::uuid[])', [[admin.id, manager.id]]);
  await pool.end();
}
