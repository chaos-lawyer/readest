import type { HorizontalSwipeAction, ViewSettings } from '@/types/book';

export const HORIZONTAL_SWIPE_ACTIONS = [
  'default',
  'previous-page',
  'next-page',
  'open-toc',
  'open-ai',
  'toggle-toolbar',
  'toggle-bookmark',
  'none',
] as const satisfies readonly HorizontalSwipeAction[];

export const normalizeHorizontalSwipeAction = (
  value: string | undefined,
  direction: 'left' | 'right',
): HorizontalSwipeAction =>
  HORIZONTAL_SWIPE_ACTIONS.find((action) => action === value) ??
  (direction === 'right' ? 'open-toc' : 'default');

export function resolveHorizontalSwipeAction(
  value: string | undefined,
  direction: 'left' | 'right',
  isAndroid: boolean,
  aiEnabled: boolean,
): HorizontalSwipeAction {
  const action = normalizeHorizontalSwipeAction(value, direction);
  if (action === 'open-ai') return aiEnabled ? action : 'default';
  // The other custom actions are Android preferences. In particular, the
  // stored Android right-swipe default must not override normal iOS/web turns.
  return isAndroid ? action : 'default';
}

/**
 * Horizontal scroll mode uses horizontal drags to scroll content, so custom
 * left/right swipe gestures are disabled there. Vertical scrolled mode and
 * paginated mode both support horizontal swipe actions.
 */
export const isHorizontalScrollMode = (settings: ViewSettings | null | undefined): boolean =>
  Boolean(settings?.scrolled && settings?.scrolledDirection === 'horizontal');

export const hasCustomHorizontalSwipes = (
  settings: ViewSettings | null | undefined,
  isAndroid: boolean,
  aiEnabled: boolean,
) =>
  !!settings &&
  !isHorizontalScrollMode(settings) &&
  !settings.disableSwipe &&
  (resolveHorizontalSwipeAction(settings.swipeLeftAction, 'left', isAndroid, aiEnabled) !==
    'default' ||
    resolveHorizontalSwipeAction(settings.swipeRightAction, 'right', isAndroid, aiEnabled) !==
      'default');

/**
 * Strict thresholds for recognizing a deliberate horizontal swipe while in
 * vertical scrolled mode, preventing false triggers during one-handed vertical
 * thumb scrolling (which often curves slightly sideways).
 */
export const SCROLLED_SWIPE_MIN_DX = 56;
export const SCROLLED_SWIPE_MAX_ABS_Y = 48;
export const SCROLLED_SWIPE_RATIO = 2.2; // <= ~24.4° from horizontal
export const SCROLLED_SWIPE_LOCK_MIN_DIST = 12;
export const SCROLLED_SWIPE_LOCK_H_MIN_DX = 18;
export const SCROLLED_SWIPE_LOCK_V_RATIO = 0.6;
export const SCROLLED_SWIPE_MAX_SCROLL_DELTA = 12;
export const SCROLLED_SWIPE_MAX_DURATION_MS = 650;
export const SCROLLED_SWIPE_LONG_DX = 110;

export type ScrolledSwipeAxis = 'undecided' | 'horizontal' | 'vertical';

export interface ScrolledSwipeTracker {
  axis: ScrolledSwipeAxis;
  maxAbsY: number;
  startScrollPos: number | null;
}

export const createScrolledSwipeTracker = (
  startScrollPos: number | null = null,
): ScrolledSwipeTracker => ({
  axis: 'undecided',
  maxAbsY: 0,
  startScrollPos,
});

/**
 * Updates the axis lock on touchmove in vertical scrolled mode.
 * Once locked to `'vertical'`, the gesture stays vertical for its entire life
 * so a scroll that later curves sideways can never trigger a horizontal action.
 */
export const updateScrolledSwipeTracker = (
  tracker: ScrolledSwipeTracker,
  deltaX: number,
  deltaY: number,
  currentScrollPos?: number | null,
): ScrolledSwipeAxis => {
  const dx = Math.abs(deltaX);
  const dy = Math.abs(deltaY);
  if (dy > tracker.maxAbsY) tracker.maxAbsY = dy;

  if (
    tracker.startScrollPos !== null &&
    currentScrollPos !== null &&
    currentScrollPos !== undefined &&
    Math.abs(currentScrollPos - tracker.startScrollPos) > SCROLLED_SWIPE_MAX_SCROLL_DELTA
  ) {
    tracker.axis = 'vertical';
    return tracker.axis;
  }

  if (tracker.maxAbsY > SCROLLED_SWIPE_MAX_ABS_Y) {
    tracker.axis = 'vertical';
    return tracker.axis;
  }

  if (tracker.axis === 'undecided' && Math.hypot(dx, dy) >= SCROLLED_SWIPE_LOCK_MIN_DIST) {
    if (dx >= SCROLLED_SWIPE_LOCK_H_MIN_DX && dx >= dy * SCROLLED_SWIPE_RATIO) {
      tracker.axis = 'horizontal';
    } else if (dy >= SCROLLED_SWIPE_LOCK_MIN_DIST && dy >= dx * SCROLLED_SWIPE_LOCK_V_RATIO) {
      tracker.axis = 'vertical';
    }
  }

  return tracker.axis;
};

/**
 * Final qualification check on touchend in vertical scrolled mode.
 */
export const qualifiesAsScrolledHorizontalSwipe = (
  tracker: ScrolledSwipeTracker,
  deltaX: number,
  deltaY: number,
  deltaT: number,
  currentScrollPos?: number | null,
): boolean => {
  updateScrolledSwipeTracker(tracker, deltaX, deltaY, currentScrollPos);
  if (tracker.axis === 'vertical') return false;

  const dx = Math.abs(deltaX);
  const effectiveY = Math.max(Math.abs(deltaY), tracker.maxAbsY);
  if (dx < SCROLLED_SWIPE_MIN_DX) return false;
  if (effectiveY > SCROLLED_SWIPE_MAX_ABS_Y) return false;
  if (dx < effectiveY * SCROLLED_SWIPE_RATIO) return false;

  // Reject slow, meandering drags unless the horizontal travel is unmistakably long.
  if (deltaT > SCROLLED_SWIPE_MAX_DURATION_MS && dx < SCROLLED_SWIPE_LONG_DX) {
    return false;
  }
  return true;
};
