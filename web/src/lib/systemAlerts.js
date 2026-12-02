/**
 * Browser/system notifications for the pending-work reminder. They work while PR Pulse is open in a tab,
 * including in the background. Phones are left out: their browsers do not allow this without more setup.
 */
export function systemAlertsSupported() {
  return typeof window !== 'undefined'
    && 'Notification' in window
    && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function systemAlertsPermission() {
  return systemAlertsSupported() ? window.Notification.permission : 'unsupported';
}

/** Returns false when the browser would not show it, so the in-app toast is all the user gets. */
export function showSystemAlert(message, onClick) {
  if (systemAlertsPermission() !== 'granted') return false;
  try {
    // One tag: a newer reminder replaces the older one instead of stacking up.
    const alert = new window.Notification('PR Pulse', { body: message, tag: 'prpulse-reminder', renotify: true });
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
