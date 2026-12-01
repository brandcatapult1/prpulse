/**
 * Rules for editing a campaign's brand, type, dates and number of months (agreed 1 December 2026).
 *  - Admins and Senior Managers only; changing a campaign to monthly sets the months, so Admins only.
 *  - Brand: only before any creator is added. Type: the same, except an Admin may change it at any time
 *    (the cycles are rebuilt, so past counts can change).
 *  - Start date: only before any collaboration has counted (including one later reopened). Cycles are rebuilt.
 *  - Shortening a project or a retainer: only if no completion, visit or deliverable date falls after the new end.
 */
import { isAdmin, isBroadRole } from './permissions.mjs';
import { ensureCampaignCycles } from './campaignCycles.mjs';

export const STRUCTURE_FIELDS = ['brand_id', 'campaign_type', 'start_date', 'end_date'];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const fail = (message, status = 409) => Object.assign(new Error(message), { status });

/** What the edit form needs to know to lock fields. */
export async function loadCampaignEditState(db, campaignId) {
  const { rows: [row] } = await db.query(
    `SELECT count(*)::int AS creator_count,
            count(*) FILTER (WHERE completed_at IS NOT NULL)::int AS counted_count
     FROM engagements WHERE campaign_id = $1`,
    [campaignId],
  );
  return row;
}

/** Work dated on or after `endExclusive` (the day after the new last day). */
async function assertNothingAfter(db, campaignId, endExclusive) {
  const { rows: [n] } = await db.query(
    `SELECT
       (SELECT count(*) FROM engagements e WHERE e.campaign_id = $1
          AND (e.completed_at AT TIME ZONE 'Asia/Kolkata')::date >= $2::date)::int AS completions,
       (SELECT count(*) FROM engagements e WHERE e.campaign_id = $1
          AND (e.visit_date >= $2::date OR e.visit_completed_date >= $2::date))::int AS visits,
       (SELECT count(*) FROM deliverables d JOIN engagements e ON e.id = d.engagement_id
          WHERE e.campaign_id = $1 AND (d.due_date >= $2::date OR d.published_date >= $2::date))::int AS deliverables`,
    [campaignId, endExclusive],
  );
  const parts = [
    [n.completions, 'completed collaboration'],
    [n.visits, 'visit'],
    [n.deliverables, 'deliverable date'],
  ].filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}${count === 1 ? '' : 's'}`);
  if (parts.length) {
    throw fail(`Cannot shorten the campaign: ${parts.join(', ')} would fall after the new end.`);
  }
}

async function dayAfter(db, date) {
  const { rows } = await db.query('SELECT ($1::date + 1)::text AS d', [date]);
  return rows[0].d;
}

async function monthsAfter(db, start, months) {
  const { rows } = await db.query('SELECT ($1::date + make_interval(months => $2::int))::date::text AS d', [start, months]);
  return rows[0].d;
}

/**
 * Drop fields that are unchanged, check the rest against the rules and say what must happen to the cycles.
 * `current` has dates as YYYY-MM-DD text. Mutates `scalars`.
 */
export async function checkStructureChange(db, campaignId, current, scalars, actor) {
  for (const key of [...STRUCTURE_FIELDS, 'term_months']) {
    if (!Object.prototype.hasOwnProperty.call(scalars, key)) continue;
    const before = current[key] == null ? null : String(current[key]);
    const after = scalars[key] == null ? null : String(scalars[key]);
    if (before === after) delete scalars[key];
  }
  const changed = (key) => Object.prototype.hasOwnProperty.call(scalars, key);
  const type = changed('campaign_type') ? scalars.campaign_type : current.campaign_type;
  // A monthly campaign stores no end date.
  if (type === 'monthly' && changed('end_date') && scalars.end_date) delete scalars.end_date;
  if (type === 'monthly' && changed('campaign_type') && current.end_date) scalars.end_date = null;

  const structural = STRUCTURE_FIELDS.filter(changed);
  const result = { rebuild: false, projectEnd: null, monthsChanged: changed('term_months') };
  if (!structural.length && !result.monthsChanged) return result;

  if (structural.length && !isBroadRole(actor?.role)) {
    throw fail('Only Admins and Senior Managers can change the brand, campaign type or dates', 403);
  }
  for (const key of ['start_date', 'end_date']) {
    if (changed(key) && scalars[key] != null && !ISO_DATE.test(scalars[key])) throw fail('Dates must be valid', 400);
  }

  const state = await loadCampaignEditState(db, campaignId);
  const replaces = (key) => changed(key) && current[key] != null; // filling in a missing value replaces nothing
  if (replaces('brand_id') && state.creator_count > 0) {
    throw fail('The brand can only be changed before any creator is added');
  }
  if (replaces('campaign_type') && state.creator_count > 0 && !isAdmin(actor?.role)) {
    throw fail('Only an Admin can change the campaign type after creators are added');
  }
  if (changed('brand_id')) {
    const { rows } = await db.query('SELECT 1 FROM brands WHERE id = $1', [scalars.brand_id]);
    if (!rows[0]) throw fail('Brand not found', 404);
  }
  if (changed('start_date')) {
    if (!scalars.start_date) throw fail('Start date is required', 400);
    if (state.counted_count > 0) {
      throw fail('The start date cannot be changed after a collaboration has counted (including one later reopened)');
    }
  }
  if (changed('campaign_type') && type === 'monthly' && !isAdmin(actor?.role)) {
    throw fail('Only admins can change a campaign to monthly (it sets the number of months)', 403);
  }
  if (result.monthsChanged && !changed('campaign_type') && !isAdmin(actor?.role)) {
    throw fail('Only admins can change the number of months', 403);
  }

  const start = changed('start_date') ? scalars.start_date : current.start_date;
  const end = changed('end_date') ? scalars.end_date : current.end_date;
  const months = changed('term_months') ? scalars.term_months : current.term_months;

  if (type === 'project' && (changed('campaign_type') || changed('start_date') || changed('end_date'))) {
    if (!start) throw fail('Start date is required', 400);
    if (!end) throw fail('End date is required for one-time projects', 400);
    if (end < start) throw fail('End date must be on or after start date', 400);
    if (!changed('campaign_type') && changed('end_date')) {
      if (current.end_date && end < current.end_date) await assertNothingAfter(db, campaignId, await dayAfter(db, end));
      result.projectEnd = end;
    }
  }
  if (type === 'monthly') {
    if ((changed('campaign_type') || result.monthsChanged) && !(Number(months) >= 1)) {
      throw fail('term_months is required for monthly recurring campaigns', 400);
    }
    if (result.monthsChanged && !changed('campaign_type') && Number(months) < Number(current.term_months) && start) {
      await assertNothingAfter(db, campaignId, await monthsAfter(db, start, Number(months)));
    }
  }
  result.rebuild = changed('campaign_type') || changed('start_date');
  return result;
}

/** Make the cycles again after the start date or type changed. Targets set per cycle are kept. */
export async function rebuildCampaignCycles(db, campaignId, { keepTargets }) {
  const { rows: old } = await db.query('SELECT cycle_number, target FROM campaign_cycles WHERE campaign_id = $1', [campaignId]);
  await db.query('DELETE FROM campaign_cycles WHERE campaign_id = $1', [campaignId]);
  const { rows: [campaign] } = await db.query(
    `SELECT id, campaign_type, start_date::text AS start_date, end_date::text AS end_date, term_months, target_collaborations
     FROM campaigns WHERE id = $1`,
    [campaignId],
  );
  await ensureCampaignCycles(db, campaign);
  if (!keepTargets) return;
  for (const row of old) {
    await db.query('UPDATE campaign_cycles SET target = $3 WHERE campaign_id = $1 AND cycle_number = $2',
      [campaignId, row.cycle_number, row.target]);
  }
}
