/**
 * Clipboard text, but only if the user has already allowed reading it, for example by pasting a
 * picture. Never makes the system ask: use it for checks the user did not start.
 */
export async function readClipboardTextIfAllowed(): Promise<string> {
  try {
    const { state } = await navigator.permissions.query({ name: 'clipboard-read' as PermissionName });
    return state === 'granted' ? await navigator.clipboard.readText() : '';
  } catch {
    // Unknown permission name (WebKit), or the window lost focus
    return '';
  }
}
