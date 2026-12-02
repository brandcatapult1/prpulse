/**
 * The "pending work" reminder for campaign managers and senior managers: their own overdue and
 * due-today follow-ups and deliverables on active campaigns. It repeats until nothing is pending.
 * A deliverable with no due date counts from 3 days after the visit; with no visit recorded it does not.
 *
 * The follow-up and open-deliverable rules mirror the Dashboard (web/src/lib/dashboardData.js);
 * keep them in step (db/tests/overdue-reminder.test.mjs compares the two).
 */
import { deliverableHasProof } from './deliverableProof.mjs';
import { loadDeliverablesByEngagementIds } from './deliverableRows.mjs';

export const REMINDER_ROLES = ['campaign_manager', 'senior_manager'];
export const REMINDER_EVERY_HOURS = 3;
const FIRST_MINUTE = 10 * 60; // 10:00 India time
const LAST_MINUTE = 19 * 60; // 19:00 India time
const UNDATED_DUE_AFTER_DAYS = 3; // after the visit

const IST_PARTS = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Monday to Saturday, 10 am to 7 pm India time. */
export function isReminderTime(now = new Date()) {
  const parts = Object.fromEntries(IST_PARTS.formatToParts(now).map((p) => [p.type, p.value]));
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return parts.weekday !== 'Sun' && minute >= FIRST_MINUTE && minute <= LAST_MINUTE;
}

/** node-pg gives a date column as local midnight, so read the local parts back. */
function isoDate(value) {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const pad = (n) => String(n).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const isFinished = (status) => status === 'collaboration_complete' || status.startsWith('dropped');

export async function countPendingWork(pool, userId, today) {
  const { rows } = await pool.query(
    `SELECT e.id, e.conversation_status::text AS status,
            e.next_follow_up_date::text AS follow_up, e.visit_date::text AS visit_date,
            e.visit_completed_date::text AS visited,
            (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today
     FROM engagements e
     JOIN campaigns cam ON cam.id = e.campaign_id
     WHERE cam.status = 'active' AND e.assigned_manager = $1`,
    [userId],
  );
  const open = rows.filter((e) => !isFinished(e.status));
  const client = await pool.connect();
  let byEngagement;
  try {
    byEngagement = await loadDeliverablesByEngagementIds(client, open.map((e) => e.id));
  } finally {
    client.release();
  }

  let followUps = 0;
  let deliverables = 0;
  for (const e of open) {
    const day = today ?? e.today;
    const pending = byEngagement[e.id].filter((d) => d.status !== 'posted' || !deliverableHasProof(d));
    if (pending.length) {
      // As on the Dashboard, this creator is listed under deliverables, not follow-ups.
      const undatedDue = e.visited ? addDays(e.visited, UNDATED_DUE_AFTER_DAYS) : null;
      deliverables += pending.filter((d) => {
        const due = isoDate(d.due_date) ?? undatedDue;
        return due !== null && due <= day;
      }).length;
      continue;
    }
    if (e.status === 'scheduled' && (e.visit_date ?? e.follow_up) === day) continue; // a visit today
    if (e.follow_up && e.follow_up <= day) followUps += 1;
  }
  return { followUps, deliverables };
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function reminderMessage({ followUps, deliverables }) {
  const parts = [];
  if (followUps) parts.push(plural(followUps, 'follow-up'));
  if (deliverables) parts.push(plural(deliverables, 'deliverable'));
  return `${parts.join(' and ')} pending`;
}

/** What is pending for this user now; message is null when there is nothing, or the role gets no reminders. */
export async function pendingWork(pool, user) {
  const counts = REMINDER_ROLES.includes(user.role)
    ? await countPendingWork(pool, user.id)
    : { followUps: 0, deliverables: 0 };
  return { ...counts, message: counts.followUps || counts.deliverables ? reminderMessage(counts) : null };
}

/** The reminder to show this user now, or null. Claiming it starts the next 3-hour wait. */
export async function takeReminder(pool, user, now = new Date()) {
  if (!REMINDER_ROLES.includes(user.role) || !isReminderTime(now)) return null;
  const waited = `(reminders_shown_at IS NULL OR reminders_shown_at <= $2::timestamptz - make_interval(hours => $3))`;
  const args = [user.id, now.toISOString(), REMINDER_EVERY_HOURS];
  const { rows: [me] } = await pool.query(`SELECT ${waited} AS due FROM users WHERE id = $1`, args);
  if (!me?.due) return null;

  const counts = await countPendingWork(pool, user.id);
  if (!counts.followUps && !counts.deliverables) return null;

  // Two open tabs asking together: only the one that moves the time forward shows it.
  const claimed = await pool.query(`UPDATE users SET reminders_shown_at = $2 WHERE id = $1 AND ${waited}`, args);
  if (!claimed.rowCount) return null;
  return { id: `reminder-${now.getTime()}`, kind: 'reminder', message: reminderMessage(counts), ...counts };
}
