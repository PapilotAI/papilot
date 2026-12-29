export function lostTaskListFocus(previous: Element, doc: Pick<Document, 'activeElement' | 'body'>): boolean {
  const active = doc.activeElement;
  if (active && active !== doc.body && active !== previous) return false;
  if (!previous.isConnected || previous.matches(':disabled')) return true;
  // A closed popover leaves its enabled menu items mounted.
  const menu = previous.closest('[popover]');
  return !!menu && !menu.matches(':popover-open');
}

export function keepDialogFocus(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab') return;
  const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')).filter(element => element.getClientRects().length > 0 && !element.closest('[inert]'));
  const first = controls[0], last = controls[controls.length - 1];
  if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
  else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
}
