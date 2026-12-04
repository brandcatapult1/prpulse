/**
 * Browser/system notifications for the pending-work reminder. They work while PR Pulse is open in a tab,
 * including in the background. Phones are left out: their browsers do not allow this without more setup.
 */
// Paused on 4 December 2026 at the team's request. Set to false to bring system notifications back.
export const SYSTEM_ALERTS_PAUSED = true;

export function systemAlertsSupported() {
  return !SYSTEM_ALERTS_PAUSED
    && typeof window !== 'undefined'
    && 'Notification' in window
    && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function systemAlertsPermission() {
  return systemAlertsSupported() ? window.Notification.permission : 'unsupported';
}

let current = null;

/** Takes down a notification that is still on screen. */
export function closeSystemAlert() {
  current?.close();
  current = null;
}

/** Returns false when the browser would not show it, so the in-app toast is all the user gets. */
export function showSystemAlert(message, onClick, { stay = false } = {}) {
  if (systemAlertsPermission() !== 'granted') return false;
  try {
    // One tag: a newer reminder replaces the older one instead of stacking up.
    // `stay` asks the browser to keep it on screen until the user closes it; the computer's own settings can override.
    const alert = new window.Notification('PR Pulse', {
      body: message, tag: 'prpulse-reminder', renotify: true, requireInteraction: stay,
    });
    current = alert;
    alert.onclick = () => {
      window.focus();
      alert.close();
      onClick?.();
    };
    return true;
  } catch {
    return false;
  }
}
