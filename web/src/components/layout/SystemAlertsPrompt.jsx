import { useState } from 'react';
import { useAuth } from '../../context/AuthContext.jsx';
import { showSystemAlert, systemAlertsPermission } from '../../lib/systemAlerts.js';
import { todayIstIso } from '../../lib/dates.js';

const ROLES = ['campaign_manager', 'senior_manager'];
const HIDDEN_KEY = 'prpulse.alertsPromptHidden';

function hiddenToday() {
  try {
    return localStorage.getItem(HIDDEN_KEY) === todayIstIso();
  } catch {
    return false;
  }
}

/** Asks managers who have not allowed alerts yet. "Not now" hides it until tomorrow. */
export function SystemAlertsPrompt() {
  const { user } = useAuth();
  const [permission, setPermission] = useState(systemAlertsPermission);
  const [hidden, setHidden] = useState(hiddenToday);

  if (!ROLES.includes(user?.role) || hidden) return null;
  if (permission !== 'default' && permission !== 'denied') return null;

  const hide = () => {
    try {
      localStorage.setItem(HIDDEN_KEY, todayIstIso());
    } catch {
      // Private windows: hidden for this visit only.
    }
    setHidden(true);
  };

  const enable = async () => {
    const answer = await window.Notification.requestPermission();
    setPermission(answer);
    if (answer === 'granted') showSystemAlert('Alerts are on. We will remind you about pending work.');
  };

  const blocked = permission === 'denied';
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-line bg-white px-4 py-3 text-sm">
      <p className="min-w-0 flex-1">
        {blocked
          ? 'Alerts for pending work are blocked in this browser. Allow notifications for this site from the icon beside the address bar, then reload.'
          : 'Get a system notification for your overdue follow-ups and deliverables while PR Pulse is open.'}
      </p>
      {!blocked && (
        <button type="button" className="btn-primary" onClick={enable}>
          Enable alerts
        </button>
      )}
      <button type="button" className="btn-ghost" onClick={hide}>
        Not now
      </button>
    </div>
  );
}
