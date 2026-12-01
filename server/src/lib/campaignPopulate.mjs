/**
 * Add creators to a campaign. The same rule as the Add Creators list is enforced when saving, so no
 * screen (or an out-of-date one) can add an inactive, archived or blacklisted creator.
 * Call inside a transaction. `skipped` = already on the campaign; `blocked` = not allowed to be added.
 */
export async function addCreatorsToCampaign(client, { campaignId, contactIds, managerId, userId }) {
  const { rows: allowedRows } = await client.query(
    `SELECT id FROM contacts
     WHERE id = ANY($1::uuid[]) AND status = 'active' AND is_blacklisted = false
     FOR SHARE`,
    [contactIds],
  );
  const allowed = new Set(allowedRows.map((row) => String(row.id)));

  const created = [];
  const skipped = [];
  const blocked = [];
  for (const contactId of contactIds) {
    if (!allowed.has(String(contactId))) {
      blocked.push(contactId);
      continue;
    }
    const { rows } = await client.query(
      `INSERT INTO engagements (contact_id, campaign_id, assigned_manager, collaboration_type, created_by)
       VALUES ($1, $2, $3, 'barter', $4)
       ON CONFLICT (contact_id, campaign_id) DO NOTHING
       RETURNING *`,
      [contactId, campaignId, managerId, userId],
    );
    if (rows[0]) created.push(rows[0]);
    else skipped.push(contactId);
  }
  return { created, skipped, blocked };
}
