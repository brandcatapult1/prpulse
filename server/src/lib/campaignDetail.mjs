import { syncCampaignTags, loadCampaignTags } from './contactTags.mjs';
import {
  assertMonthlyTermMonths,
  parseRequiredTargetCollaborations,
} from './campaignValidation.mjs';
import {
  ensureCampaignCycles,
  listCampaignCycles,
  pickCurrentCycle,
  adjustMonthlyCampaignTermMonths,
} from './campaignCycles.mjs';
import { todayIst } from './constants.mjs';
import { assertCreatorAssignedForCampaignManager } from './permissions.mjs';
import { checkStructureChange, loadCampaignEditState, rebuildCampaignCycles } from './campaignEditRules.mjs';

const SCALAR_FIELDS = new Set([
  'campaign_name',
  'brand_id',
  'status',
  'target_collaborations',
  'term_months',
  'start_date',
  'end_date',
  'campaign_type',
]);

const ALLOWED_STATUSES = new Set(['draft', 'active', 'paused', 'completed', 'archived']);
const ALLOWED_TYPES = new Set(['monthly', 'project']);

function trimOrNull(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text || null;
}

export function parseCampaignPatch(body) {
  const input = body ?? {};
  const scalars = {};
  let hasChange = false;

  for (const key of SCALAR_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    hasChange = true;

    if (key === 'campaign_name') {
      const name = trimOrNull(input[key]);
      if (!name) throw Object.assign(new Error('Campaign name cannot be empty'), { status: 400 });
      scalars[key] = name;
      continue;
    }

    if (key === 'brand_id') {
      if (!/^[0-9a-f-]{36}$/i.test(String(input[key] ?? ''))) {
        throw Object.assign(new Error('Select a brand'), { status: 400 });
      }
      scalars[key] = String(input[key]);
      continue;
    }

    if (key === 'status') {
      if (!ALLOWED_STATUSES.has(input[key])) {
        throw Object.assign(new Error('Invalid campaign status'), { status: 400 });
      }
      scalars[key] = input[key];
      continue;
    }

    if (key === 'campaign_type') {
      if (!ALLOWED_TYPES.has(input[key])) {
        throw Object.assign(new Error('Invalid campaign type'), { status: 400 });
      }
      scalars[key] = input[key];
      if (input[key] === 'project') {
        scalars.term_months = null;
      }
      continue;
    }

    if (key === 'target_collaborations') {
      scalars[key] = parseRequiredTargetCollaborations(input[key]);
      continue;
    }

    if (key === 'term_months') {
      if (input[key] === '' || input[key] == null) {
        scalars[key] = null;
      } else {
        const n = Number(input[key]);
        if (!Number.isInteger(n) || n < 1) {
          throw Object.assign(new Error('term_months must be a positive integer'), { status: 400 });
        }
        scalars[key] = n;
      }
      continue;
    }

    scalars[key] = input[key] || null;
  }

  if (scalars.campaign_type === 'project') {
    scalars.term_months = null;
  }

  let tag_ids;
  if (Object.prototype.hasOwnProperty.call(input, 'tag_ids')) {
    hasChange = true;
    if (!Array.isArray(input.tag_ids)) {
      throw Object.assign(new Error('tag_ids must be an array'), { status: 400 });
    }
    tag_ids = [...new Set(input.tag_ids.filter(Boolean))];
  }

  let manager_ids;
  if (Object.prototype.hasOwnProperty.call(input, 'manager_ids')) {
    hasChange = true;
    if (!Array.isArray(input.manager_ids)) {
      throw Object.assign(new Error('manager_ids must be an array'), { status: 400 });
    }
    manager_ids = [...new Set(input.manager_ids.filter(Boolean).map(String))];
    if (manager_ids.length === 0) {
      throw Object.assign(new Error('Select at least one account manager'), { status: 400 });
    }
  }

  if (!hasChange) {
    throw Object.assign(new Error('No valid fields to update'), { status: 400 });
  }

  return { scalars, tag_ids, manager_ids };
}

function coerceCampaignScalars(row) {
  return {
    ...row,
    target_collaborations:
      row.target_collaborations != null ? Number(row.target_collaborations) : null,
    term_months: row.term_months != null ? Number(row.term_months) : null,
    completed_collaborations: Number(row.completed_collaborations ?? 0),
    remaining_collaborations:
      row.remaining_collaborations != null ? Number(row.remaining_collaborations) : null,
    achievement_pct: row.achievement_pct != null ? Number(row.achievement_pct) : null,
  };
}

export async function loadCampaignManagers(client, campaignId) {
  const { rows } = await client.query(
    `SELECT u.id, u.full_name, u.role
     FROM campaign_managers cm
     JOIN users u ON u.id = cm.user_id
     WHERE cm.campaign_id = $1
     ORDER BY u.full_name`,
    [campaignId],
  );
  return rows;
}

export async function loadCampaignDetail(client, campaignId) {
  const { rows } = await client.query(
    `SELECT cam.*, cam.start_date::text AS start_date, cam.end_date::text AS end_date, b.brand_name
     FROM campaigns cam
     JOIN brands b ON b.id = cam.brand_id
     WHERE cam.id = $1`,
    [campaignId],
  );
  const row = rows[0];
  if (!row) return null;

  const campaign = coerceCampaignScalars(row);
  const materialized = await ensureCampaignCycles(client, campaign);
  if (materialized) {
    await client.query('SELECT recompute_campaign_metrics($1::uuid)', [campaignId]);
    const refreshed = await client.query(
      `SELECT cam.*, cam.start_date::text AS start_date, cam.end_date::text AS end_date, b.brand_name
       FROM campaigns cam
       JOIN brands b ON b.id = cam.brand_id
       WHERE cam.id = $1`,
      [campaignId],
    );
    if (refreshed.rows[0]) {
      Object.assign(campaign, coerceCampaignScalars(refreshed.rows[0]));
    }
  }

  const tags = await loadCampaignTags(client, campaignId);
  const cycles = await listCampaignCycles(client, campaignId);
  const current_cycle = pickCurrentCycle(cycles, todayIst());
  const managers = await loadCampaignManagers(client, campaignId);
  const edit_state = await loadCampaignEditState(client, campaignId);

  return {
    ...campaign,
    tags,
    tag_names: tags.map((t) => t.name),
    cycles,
    current_cycle,
    managers,
    edit_state,
  };
}

async function assertTagIdsExist(client, tagIds) {
  if (!tagIds?.length) return;
  const { rows } = await client.query('SELECT id FROM tags WHERE id = ANY($1::uuid[])', [tagIds]);
  if (rows.length !== tagIds.length) {
    throw Object.assign(new Error('One or more tag ids are invalid'), { status: 400 });
  }
}

export async function applyCampaignPatch(client, campaignId, body, actor = null) {
  const patch = parseCampaignPatch(body);

  const existing = await client.query(
    `SELECT brand_id, campaign_type, term_months, target_collaborations,
            start_date::text AS start_date, end_date::text AS end_date
     FROM campaigns WHERE id = $1 FOR UPDATE`,
    [campaignId],
  );
  if (!existing.rows[0]) {
    throw Object.assign(new Error('Campaign not found'), { status: 404 });
  }

  const current = existing.rows[0];
  const structure = await checkStructureChange(client, campaignId, current, patch.scalars, actor);
  const effectiveType = patch.scalars.campaign_type ?? current.campaign_type;
  const effectiveTermMonths = Object.prototype.hasOwnProperty.call(patch.scalars, 'term_months')
    ? patch.scalars.term_months
    : current.term_months;

  // Same type and start: add or remove months at the end (completed work blocks removal).
  // When the type or start changes, the cycles are rebuilt after the update instead.
  if (structure.monthsChanged && !structure.rebuild && effectiveType === 'monthly') {
    await adjustMonthlyCampaignTermMonths(
      client,
      { id: campaignId, ...current },
      Number(patch.scalars.term_months),
    );
  }

  if (
    Object.prototype.hasOwnProperty.call(patch.scalars, 'target_collaborations')
    || Object.prototype.hasOwnProperty.call(patch.scalars, 'term_months')
    || Object.prototype.hasOwnProperty.call(patch.scalars, 'campaign_type')
  ) {
    assertMonthlyTermMonths(effectiveType, effectiveTermMonths);
  }

  if (patch.tag_ids !== undefined) {
    await assertTagIdsExist(client, patch.tag_ids);
  }

  if (patch.manager_ids !== undefined) {
    // A campaign manager cannot remove themselves — mirrors the create rule
    // and prevents CMs from cutting off their own access mid-edit.
    if (actor) assertCreatorAssignedForCampaignManager(actor, patch.manager_ids);

    // Only managers being newly added must be active and eligible. Managers
    // already on the campaign are kept as-is, so a deactivated or re-roled
    // manager cannot block unrelated edits such as completing or archiving.
    const { rows: assigned } = await client.query(
      'SELECT user_id FROM campaign_managers WHERE campaign_id = $1',
      [campaignId],
    );
    const alreadyAssigned = new Set(assigned.map((r) => String(r.user_id)));
    const added = patch.manager_ids.filter((id) => !alreadyAssigned.has(String(id)));

    const { rows: validManagers } = await client.query(
      `SELECT id FROM users
       WHERE id = ANY($1::uuid[])
         AND is_active
         AND role IN ('campaign_manager', 'senior_manager', 'admin')`,
      [added],
    );
    if (validManagers.length !== added.length) {
      throw Object.assign(new Error('One or more account managers are invalid'), { status: 400 });
    }
  }

  const sets = [];
  const params = [campaignId];
  let idx = 2;

  for (const [key, value] of Object.entries(patch.scalars)) {
    sets.push(`${key} = $${idx}`);
    params.push(value);
    idx += 1;
  }

  if (sets.length > 0) {
    await client.query(
      `UPDATE campaigns SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
      params,
    );
  }

  if (structure.rebuild) {
    await rebuildCampaignCycles(client, campaignId, { keepTargets: patch.scalars.campaign_type === undefined });
  } else if (structure.projectEnd) {
    await client.query('UPDATE campaign_cycles SET cycle_end = $2::date + 1 WHERE campaign_id = $1 AND cycle_number = 1',
      [campaignId, structure.projectEnd]);
  }

  // A changed target applies to the current and later cycles; earlier cycles keep their own target.
  // (Compared with the old value so that unrelated edits, which resend the target, change nothing.)
  if (
    patch.scalars.target_collaborations !== undefined
    && Number(patch.scalars.target_collaborations) !== Number(current.target_collaborations)
  ) {
    const current_cycle = pickCurrentCycle(await listCampaignCycles(client, campaignId), todayIst());
    if (current_cycle) {
      await client.query(
        'UPDATE campaign_cycles SET target = $2 WHERE campaign_id = $1 AND cycle_number >= $3',
        [campaignId, patch.scalars.target_collaborations, current_cycle.cycle_number],
      );
    }
  }

  if (patch.tag_ids !== undefined) {
    await syncCampaignTags(client, campaignId, patch.tag_ids);
  }

  if (patch.manager_ids !== undefined) {
    await client.query(
      `DELETE FROM campaign_managers
       WHERE campaign_id = $1 AND user_id <> ALL($2::uuid[])`,
      [campaignId, patch.manager_ids],
    );
    for (const managerId of patch.manager_ids) {
      await client.query(
        `INSERT INTO campaign_managers (campaign_id, user_id) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`,
        [campaignId, managerId],
      );
    }
  }

  // Changing the target re-bases remaining_collaborations, achievement_pct and
  // campaign_health, but no deliverable/status trigger fires on a target edit.
  // Recompute in-transaction so the rollups update immediately (and commit with
  // this same campaign update), rather than going stale until the next event.
  if (
    Object.prototype.hasOwnProperty.call(patch.scalars, 'target_collaborations')
    || Object.prototype.hasOwnProperty.call(patch.scalars, 'term_months')
    || structure.rebuild
    || structure.projectEnd
  ) {
    await client.query('SELECT recompute_campaign_metrics($1::uuid)', [campaignId]);
  }

  return loadCampaignDetail(client, campaignId);
}

export async function assignCampaignTagsOnCreate(client, campaignId, tagIds) {
  if (!Array.isArray(tagIds) || tagIds.length === 0) return;
  await assertTagIdsExist(client, tagIds);
  await syncCampaignTags(client, campaignId, tagIds);
}
