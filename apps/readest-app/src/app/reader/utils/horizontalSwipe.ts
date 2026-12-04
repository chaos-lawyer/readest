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

export const hasCustomHorizontalSwipes = (
  settings: ViewSettings | null | undefined,
  isAndroid: boolean,
  aiEnabled: boolean,
) =>
  !!settings &&
  !settings.scrolled &&
  !settings.disableSwipe &&
  (resolveHorizontalSwipeAction(settings.swipeLeftAction, 'left', isAndroid, aiEnabled) !==
    'default' ||
    resolveHorizontalSwipeAction(settings.swipeRightAction, 'right', isAndroid, aiEnabled) !==
      'default');
