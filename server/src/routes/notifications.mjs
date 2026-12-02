import { Router } from 'express';
import { pool } from '../db.mjs';
import { requireAuth } from '../middleware/auth.mjs';
import { pendingWork, takeReminder } from '../lib/overdueReminder.mjs';

export const notificationsRouter = Router();

/**
 * Toasts this user has not seen yet (newest 10, including ones from while they were away).
 * Reading marks them seen. A user's first check starts from now, so old history is not replayed.
 * A hidden tab asks with ?background=1 and gets only the pending-work reminder: event toasts would
 * disappear unseen there.
 */
notificationsRouter.get('/', requireAuth, async (req, res) => {
  try {
    let items = [];
    if (req.query.background !== '1') {
      const { rows: [me] } = await pool.query(
        'SELECT notifications_seen_at FROM users WHERE id = $1',
        [req.user.id],
      );
      const seenAt = me?.notifications_seen_at;
      if (seenAt) {
        const { rows } = await pool.query(
          `SELECT id, kind, message, created_at FROM notifications
           WHERE created_at > $1 AND $2 = ANY(audience_roles)
             AND (actor_id IS NULL OR actor_id <> $3)
           ORDER BY created_at DESC LIMIT 10`,
          [seenAt, req.user.role, req.user.id],
        );
        items = rows.reverse();
      }
      await pool.query('UPDATE users SET notifications_seen_at = now() WHERE id = $1', [req.user.id]);
    }
    const reminder = await takeReminder(pool, req.user);
    if (reminder) items.push(reminder);
    res.json(items);
  } catch (err) {
    res.status(503).json({ error: err.message ?? 'Could not load notifications' });
  }
});

/** For the fixed bar: what is pending right now, at any hour. Changes nothing. */
notificationsRouter.get('/pending', requireAuth, async (req, res) => {
  try {
    res.json(await pendingWork(pool, req.user));
  } catch (err) {
    res.status(503).json({ error: err.message ?? 'Could not load pending work' });
  }
});
