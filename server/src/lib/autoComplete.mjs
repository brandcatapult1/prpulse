import { recordEngagementPatchActivity } from './engagementActivity.mjs';

/**
 * Marking the final deliverable posted completes the collaboration there and then, so the time it was
 * finished (completed_at, which decides the reporting cycle) is recorded by the app, not typed in.
 * Call inside the write's transaction, after screenshots are saved, only when that write turned a
 * deliverable into 'posted'. Editing already-posted proof or deleting a deliverable never completes.
 * Without a collaboration reason it throws, which rolls the posting back.
 */
export async function completeIfFinalDeliverablePosted(client, user, engagementId) {
  const { rows: [current] } = await client.query('SELECT * FROM engagements WHERE id = $1 FOR UPDATE', [engagementId]);
  if (current?.conversation_status !== 'awaiting_final_deliverables') return false;

  const { rows: [check] } = await client.query('SELECT fn_engagement_deliverables_complete($1::uuid) AS done', [engagementId]);
  if (!check.done) return false;

  if (!current.primary_collaboration_reason) {
    throw Object.assign(
      new Error('This is the final deliverable. Add a collaboration reason first (open the creator’s card or booking page), then mark it Posted.'),
      { status: 422, code: 'collab_reason_required' },
    );
  }

  const { rows: [updated] } = await client.query(
    `UPDATE engagements
     SET conversation_status = 'collaboration_complete', next_follow_up_date = NULL,
         last_status_change_at = now(), updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [engagementId],
  );
  await recordEngagementPatchActivity(client, user, current, updated, {
    conversation_status: 'collaboration_complete',
    next_follow_up_date: null,
  });
  return true;
}
