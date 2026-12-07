// @vitest-environment happy-dom
import { bookDataStoreHooks } from '@/__tests__/helpers/book-data-store-mock';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({
  viewSettings: {} as Record<string, unknown>,
  setViewSettings: vi.fn(),
  setHoveredBookKey: vi.fn(),
  hoveredBookKey: null as string | null,
  isAndroidApp: false,
  aiEnabled: false,
  isFixedLayout: true,
  setConfig: vi.fn(),
  setSideBarBookKey: vi.fn(),
  setSideBarVisible: vi.fn(),
  setSearchBarVisible: vi.fn(),
}));

vi.mock('@/utils/bridge', () => ({
  interceptKeys: vi.fn(),
  getScreenBrightness: vi.fn(),
  setScreenBrightness: vi.fn(),
}));
vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => false,
}));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ appService: { isMobileApp: true, isAndroidApp: h.isAndroidApp } }),
}));
vi.mock('@/store/readerStore', () => ({
  useReaderStore: Object.assign(
    () => ({
      getViewSettings: () => h.viewSettings,
      getViewState: () => ({ inited: true }),
      hoveredBookKey: h.hoveredBookKey,
      setHoveredBookKey: h.setHoveredBookKey,
    }),
    {
      getState: () => ({
        hoveredBookKey: h.hoveredBookKey,
        setHoveredBookKey: h.setHoveredBookKey,
        getViewSettings: () => h.viewSettings,
        setViewSettings: h.setViewSettings,
      }),
    },
  ),
}));
vi.mock('@/store/bookDataStore', () => ({
  ...bookDataStoreHooks(
    Object.assign(() => ({}), {
      getState: () => ({
        getBookData: () => ({ isFixedLayout: h.isFixedLayout }),
        getConfig: () => ({ viewSettings: { sideBarTab: 'annotations' } }),
        setConfig: h.setConfig,
      }),
    }),
  ),
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: Object.assign(
    (selector?: (s: { settings: Record<string, unknown> }) => unknown) => {
      const state = { settings: { aiSettings: { enabled: h.aiEnabled } } };
      return selector ? selector(state) : state;
    },
    { getState: () => ({ settings: { aiSettings: { enabled: h.aiEnabled } } }) },
  ),
}));
vi.mock('@/store/sidebarStore', () => ({
  useSidebarStore: Object.assign(() => ({}), {
    getState: () => ({
      sideBarBookKey: 'book-1',
      setSideBarBookKey: h.setSideBarBookKey,
      setSideBarVisible: h.setSideBarVisible,
      setSearchBarVisible: h.setSearchBarVisible,
    }),
  }),
}));

import { usePagination } from '@/app/reader/hooks/usePagination';
import {
  dispatchTouchInterceptors,
  type TouchDetail,
} from '@/app/reader/hooks/useTouchInterceptor';
import type { FoliateView } from '@/types/view';
import { useNotebookStore } from '@/store/notebookStore';

const BOOK_KEY = 'book-1';

const setup = (
  panX: number | null,
  { atStart = false, atEnd = false, hasSelection = false } = {},
) => {
  const view = {
    renderer: {
      scrolled: false,
      getContents: () => [{ doc: { getSelection: () => ({ isCollapsed: !hasSelection }) } }],
      panX,
      atStart,
      atEnd,
      getAttribute: () => null,
      setAttribute: vi.fn(),
    },
    book: {
      dir: 'ltr' as const,
      rendition: { layout: h.isFixedLayout ? 'pre-paginated' : 'reflowable' },
    },
    isOverflowX: () => panX !== null,
    isOverflowY: () => true,
    next: vi.fn(),
    prev: vi.fn(),
    pan: vi.fn(),
  };
  renderHook(() =>
    usePagination(
      BOOK_KEY,
      { current: view as unknown as FoliateView },
      { current: document.createElement('div') },
    ),
  );
  // A fast horizontal drag: `deltaX` < 0 drags the content left (toward the
  // page's right edge), > 0 drags it right.
  const swipe = (deltaX: number, withStart = true, deltaY = 0) => {
    const start = { screenX: 500, screenY: 400 };
    const end = { screenX: 500 + deltaX, screenY: 400 + deltaY };
    const detail = (phase: TouchDetail['phase'], deltaT: number): TouchDetail => ({
      phase,
      touch: phase === 'start' ? start : end,
      touchStart: start,
      deltaX: phase === 'start' ? 0 : deltaX,
      deltaY: phase === 'start' ? 0 : deltaY,
      deltaT,
    });
    if (withStart) {
      dispatchTouchInterceptors(BOOK_KEY, detail('start', 0));
      dispatchTouchInterceptors(BOOK_KEY, detail('move', 50));
    }
    return dispatchTouchInterceptors(BOOK_KEY, detail('end', 100));
  };
  return { view, swipe };
};

beforeEach(() => {
  h.setViewSettings.mockClear();
  h.setHoveredBookKey.mockClear();
  h.hoveredBookKey = null;
  h.isAndroidApp = false;
  h.aiEnabled = false;
  useNotebookStore.setState({ isNotebookVisible: false, notebookActiveTab: 'notes' });
  h.isFixedLayout = true;
  h.viewSettings = { scrolled: false, zoomLevel: 200, zoomMode: 'fit-page' };
});

afterEach(() => {
  cleanup();
});

describe('swipe on a zoomed fixed-layout page', () => {
  test('dragging past the right edge turns to the next page', () => {
    const { view, swipe } = setup(1);
    expect(swipe(-200)).toBe(true);
    expect(view.next).toHaveBeenCalledTimes(1);
  });

  test('dragging past the left edge turns to the previous page', () => {
    const { view, swipe } = setup(0);
    expect(swipe(200)).toBe(true);
    expect(view.prev).toHaveBeenCalledTimes(1);
  });

  test('a page with no horizontal overflow turns either way', () => {
    const { view, swipe } = setup(null);
    swipe(-200);
    swipe(200);
    expect(view.next).toHaveBeenCalledTimes(1);
    expect(view.prev).toHaveBeenCalledTimes(1);
  });

  test('the page turned to opens at 100% zoom', () => {
    const { view, swipe } = setup(1);
    swipe(-200);
    expect(view.renderer.setAttribute).toHaveBeenCalledWith('scale-factor', 100);
    expect(h.setViewSettings).toHaveBeenCalledWith(
      BOOK_KEY,
      expect.objectContaining({ zoomLevel: 100 }),
    );
  });

  test('the last page keeps its zoom when there is no page to turn to', () => {
    const { view, swipe } = setup(1, { atEnd: true });
    swipe(-200);
    expect(view.renderer.setAttribute).not.toHaveBeenCalled();
    expect(h.viewSettings['zoomLevel']).toBe(200);
  });

  test('the first page keeps its zoom when there is no page to turn back to', () => {
    const { view, swipe } = setup(0, { atStart: true });
    swipe(200);
    expect(view.renderer.setAttribute).not.toHaveBeenCalled();
    expect(h.viewSettings['zoomLevel']).toBe(200);
  });

  test('dragging away from the edge only pans', () => {
    const { view, swipe } = setup(1);
    expect(swipe(200)).toBe(false);
    expect(view.next).not.toHaveBeenCalled();
    expect(view.prev).not.toHaveBeenCalled();
  });

  test('a drag starting mid-page only pans, even toward an edge', () => {
    const { view, swipe } = setup(0.5);
    expect(swipe(-200)).toBe(false);
    expect(swipe(200)).toBe(false);
    expect(view.next).not.toHaveBeenCalled();
    expect(view.prev).not.toHaveBeenCalled();
  });

  test('a drag whose start was not seen only pans', () => {
    const { view, swipe } = setup(1);
    swipe(-200);
    h.viewSettings['zoomLevel'] = 200;
    expect(swipe(-200, false)).toBe(false);
    expect(view.next).toHaveBeenCalledTimes(1);
  });

  test('a right-to-left book turns forward past the left edge', () => {
    h.viewSettings = { ...h.viewSettings, rtl: true };
    const { view, swipe } = setup(0);
    swipe(200);
    expect(view.next).toHaveBeenCalledTimes(1);
  });
});

describe('Android horizontal swipe actions', () => {
  beforeEach(() => {
    h.isAndroidApp = true;
    h.isFixedLayout = false;
    h.viewSettings = {
      scrolled: false,
      zoomLevel: 100,
      zoomMode: 'fit-page',
      swipeLeftAction: 'previous-page',
      swipeRightAction: 'toggle-toolbar',
    };
  });

  test('opens the current book table of contents by default on a right swipe', () => {
    delete h.viewSettings['swipeLeftAction'];
    delete h.viewSettings['swipeRightAction'];
    const { view, swipe } = setup(null);

    expect(swipe(160)).toBe(true);
    expect(h.setConfig).toHaveBeenCalledWith(
      BOOK_KEY,
      expect.objectContaining({ viewSettings: { sideBarTab: 'toc' } }),
    );
    expect(h.setSideBarBookKey).toHaveBeenCalledWith(BOOK_KEY);
    expect(h.setSearchBarVisible).toHaveBeenCalledWith(false);
    expect(h.setSideBarVisible).toHaveBeenCalledWith(true);
    expect(view.next).not.toHaveBeenCalled();
    expect(view.prev).not.toHaveBeenCalled();

    expect(swipe(-160)).toBe(true);
    expect(view.next).toHaveBeenCalledOnce();
  });

  test('supports separate left and right actions without a second page turn', () => {
    const { view, swipe } = setup(null);
    expect(swipe(-160)).toBe(true);
    expect(view.prev).toHaveBeenCalledTimes(1);
    expect(swipe(160)).toBe(true);
    expect(view.next).not.toHaveBeenCalled();
    expect(h.setHoveredBookKey).toHaveBeenLastCalledWith(BOOK_KEY);
    h.hoveredBookKey = BOOK_KEY;
    expect(swipe(160)).toBe(true);
    expect(h.setHoveredBookKey).toHaveBeenLastCalledWith(null);
  });

  test('keeps physical page direction for the unconfigured side, including RTL', () => {
    h.viewSettings['swipeRightAction'] = 'default';
    h.viewSettings['rtl'] = true;
    const { view, swipe } = setup(null);
    expect(swipe(160)).toBe(true);
    expect(view.next).toHaveBeenCalledOnce();
    expect(swipe(-160)).toBe(true);
    expect(view.prev).toHaveBeenCalledOnce();
  });

  test('None consumes the swipe without moving the page or toolbar', () => {
    h.viewSettings['swipeLeftAction'] = 'none';
    const { view, swipe } = setup(null);
    expect(swipe(-160)).toBe(true);
    expect(view.prev).not.toHaveBeenCalled();
    expect(view.next).not.toHaveBeenCalled();
    expect(h.setHoveredBookKey).not.toHaveBeenCalled();
  });

  test.each([
    ['desktop', { isAndroidApp: false }, {}, false],
    [
      'horizontal continuous scroll',
      {},
      { scrolled: true, scrolledDirection: 'horizontal' },
      false,
    ],
    ['swipes disabled', {}, { disableSwipe: true }, false],
    ['selection', {}, {}, true],
  ] as const)('does not run custom actions during %s', (_label, platform, settings, hasSelection) => {
    Object.assign(h, platform);
    Object.assign(h.viewSettings, settings);
    const { view, swipe } = setup(null, { hasSelection });
    expect(swipe(-160)).toBe(false);
    expect(view.prev).not.toHaveBeenCalled();
  });

  test('supports deliberate horizontal swipe actions in vertical scrolled mode while rejecting diagonal drags', () => {
    Object.assign(h.viewSettings, { scrolled: true, scrolledDirection: 'vertical' });
    const { swipe } = setup(null);
    // Clean horizontal swipe right triggers toggle-toolbar
    expect(swipe(160, true, 10)).toBe(true);
    expect(h.setHoveredBookKey).toHaveBeenCalledWith('book-1');
    h.setHoveredBookKey.mockClear();

    // Diagonal swipe (100px X, 55px Y) is rejected to avoid conflicting with vertical scroll
    expect(swipe(100, true, 55)).toBe(false);
    expect(h.setHoveredBookKey).not.toHaveBeenCalled();

    // Short horizontal jitter (45px X) is rejected in scrolled mode
    expect(swipe(45, true, 0)).toBe(false);
    expect(h.setHoveredBookKey).not.toHaveBeenCalled();
  });

  test('leaves a vertical drag or a release without a touch start alone', () => {
    const { view, swipe } = setup(null);
    expect(swipe(-160, true, 210)).toBe(false);
    expect(swipe(-160, false)).toBe(false);
    expect(view.prev).not.toHaveBeenCalled();
  });
});

describe('AI Assistant swipe action', () => {
  test.each([
    ['swipeLeftAction', -160, true],
    ['swipeRightAction', 160, true],
    ['swipeLeftAction', -160, false],
    ['swipeRightAction', 160, false],
  ] as const)('opens the assistant for %s (%s, Android %s)', (setting, distance, android) => {
    h.isAndroidApp = android;
    h.isFixedLayout = false;
    h.aiEnabled = true;
    h.viewSettings[setting] = 'open-ai';
    const { view, swipe } = setup(null);
    expect(swipe(distance)).toBe(true);
    expect(useNotebookStore.getState()).toMatchObject({
      notebookActiveTab: 'ai',
      isNotebookVisible: true,
    });
    expect(view.next).not.toHaveBeenCalled();
    expect(view.prev).not.toHaveBeenCalled();
  });

  test('keeps normal pagination when the assistant is disabled', () => {
    h.viewSettings['swipeLeftAction'] = 'open-ai';
    const { view, swipe } = setup(null);
    expect(swipe(-160)).toBe(true);
    expect(view.next).toHaveBeenCalledOnce();
    expect(useNotebookStore.getState().isNotebookVisible).toBe(false);
  });
});
