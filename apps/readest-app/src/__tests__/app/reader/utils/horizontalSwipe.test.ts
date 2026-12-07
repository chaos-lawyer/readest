import { describe, expect, it } from 'vitest';
import {
  createScrolledSwipeTracker,
  hasCustomHorizontalSwipes,
  qualifiesAsScrolledHorizontalSwipe,
  updateScrolledSwipeTracker,
} from '@/app/reader/utils/horizontalSwipe';
import type { ViewSettings } from '@/types/book';

describe('scrolled-mode horizontal swipe recognition', () => {
  it('enables custom horizontal swipes in vertical scrolled mode but disables them in horizontal scrolled mode', () => {
    const base = {
      scrolled: true,
      disableSwipe: false,
      swipeLeftAction: 'toggle-bookmark',
      swipeRightAction: 'open-toc',
    } as ViewSettings;

    expect(hasCustomHorizontalSwipes({ ...base, scrolledDirection: 'vertical' }, true, false)).toBe(
      true,
    );
    expect(
      hasCustomHorizontalSwipes({ ...base, scrolledDirection: 'horizontal' }, true, false),
    ).toBe(false);
  });

  it('accepts a clean, deliberate horizontal swipe in vertical scrolled mode', () => {
    const tracker = createScrolledSwipeTracker(500);
    expect(updateScrolledSwipeTracker(tracker, 24, 4, 500)).toBe('horizontal');
    expect(updateScrolledSwipeTracker(tracker, 72, 10, 502)).toBe('horizontal');
    expect(qualifiesAsScrolledHorizontalSwipe(tracker, 90, 12, 220, 502)).toBe(true);
  });

  it('permanently locks to vertical when the gesture starts vertically, even if it later curves sideways', () => {
    const tracker = createScrolledSwipeTracker(500);
    // Thumb starts scrolling down
    expect(updateScrolledSwipeTracker(tracker, 6, 20, 505)).toBe('vertical');
    // Later curves horizontally back to near deltaY = 0
    expect(updateScrolledSwipeTracker(tracker, 120, 5, 505)).toBe('vertical');
    expect(qualifiesAsScrolledHorizontalSwipe(tracker, 130, 4, 240, 505)).toBe(false);
  });

  it('rejects a horizontal gesture if the page actually scrolled vertically', () => {
    const tracker = createScrolledSwipeTracker(500);
    expect(updateScrolledSwipeTracker(tracker, 30, 5, 500)).toBe('horizontal');
    // Document scrolled by 25px during the touch
    expect(qualifiesAsScrolledHorizontalSwipe(tracker, 100, 8, 200, 525)).toBe(false);
  });

  it('rejects diagonal swipes, short jitters, and slow meandering drags', () => {
    // Diagonal (ratio 80 / 45 = 1.77 < 2.2)
    const diagonal = createScrolledSwipeTracker(100);
    expect(qualifiesAsScrolledHorizontalSwipe(diagonal, 80, 45, 200, 100)).toBe(false);

    // Short horizontal jitter (< 56px)
    const shortJitter = createScrolledSwipeTracker(100);
    expect(qualifiesAsScrolledHorizontalSwipe(shortJitter, 48, 2, 150, 100)).toBe(false);

    // Slow meandering drag (> 650ms and < 110px)
    const slowDrag = createScrolledSwipeTracker(100);
    expect(qualifiesAsScrolledHorizontalSwipe(slowDrag, 80, 5, 900, 100)).toBe(false);
  });
});
