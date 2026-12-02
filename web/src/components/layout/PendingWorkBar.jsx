import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/AuthContext.jsx';
import { DATA_CHANGED_EVENT, notificationsApi } from '../../lib/api.js';
import { closeSystemAlert } from '../../lib/systemAlerts.js';

const ROLES = ['campaign_manager', 'senior_manager'];
const CHECK_MS = 30_000;

/**
 * Managers' pending work, fixed under the header. It has no close button: it goes when nothing is pending.
 * Unlike a system notification it needs no permission.
 */
export function PendingWorkBar() {
  const { user } = useAuth();
  const { pathname } = useLocation();
  const [message, setMessage] = useState(null);
  const applies = ROLES.includes(user?.role);

  const check = useCallback(async () => {
    if (!applies || document.hidden) return;
    try {
      const pending = await notificationsApi.pending();
      setMessage(pending?.message ?? null);
      if (!pending?.message) closeSystemAlert();
    } catch {
      // Keep what is shown; the next check will try again.
    }
  }, [applies]);

  useEffect(() => {
    check();
  }, [check, pathname]);

  useEffect(() => {
    const interval = setInterval(check, CHECK_MS);
    window.addEventListener(DATA_CHANGED_EVENT, check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(interval);
      window.removeEventListener(DATA_CHANGED_EVENT, check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [check]);

  if (!applies || !message) return null;

  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 md:px-5">
      <span className="min-w-0 flex-1 font-medium">{message} (due today or overdue)</span>
      {pathname !== '/' && (
        <Link to="/" className="font-semibold underline">
          Open Dashboard
        </Link>
      )}
    </div>
  );
}
