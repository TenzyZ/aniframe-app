import { getActiveCssZoom } from './interfaceScale';

/** Gap kept between a context menu and the window edges. */
export const CONTEXT_MENU_MARGIN = 10;

/**
 * Puts an open `position: fixed` menu at the pointer, moved as far as needed to stay inside the
 * window, and capped in height so a short window scrolls it. Measures the rendered menu, so call it
 * from a layout effect. `anchorX` / `anchorY` are the pointer event's client coordinates.
 */
export function positionContextMenu(menu: HTMLElement, anchorX: number, anchorY: number): void {
  // The web build scales the interface with root CSS `zoom`: pointer and window sizes stay in
  // unzoomed pixels, while `left` / `offsetWidth` are zoomed ones. The desktop app's zoom is 1.
  const zoom = getActiveCssZoom();
  const viewportWidth = window.innerWidth / zoom;
  const viewportHeight = window.innerHeight / zoom;
  const margin = CONTEXT_MENU_MARGIN;

  // Cap the height first: the clamp below must see the height the menu will really have.
  menu.style.maxHeight = `${viewportHeight - margin * 2}px`;

  const left = Math.min(anchorX / zoom, viewportWidth - menu.offsetWidth - margin);
  const top = Math.min(anchorY / zoom, viewportHeight - menu.offsetHeight - margin);
  menu.style.left = `${Math.max(margin, left)}px`;
  menu.style.top = `${Math.max(margin, top)}px`;
}
