// @vitest-environment happy-dom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => ({
  saveViewSettings: vi.fn(),
  isAndroidApp: false,
  items: ['copy', 'share', 'systemdictionary', 'wordflow'],
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { isAndroidApp: h.isAndroidApp } }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ getViewSettings: () => undefined }),
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: { globalViewSettings: { annotationToolbarItems: h.items } },
  }),
}));

vi.mock('@/helpers/settings', () => ({
  saveViewSettings: h.saveViewSettings,
}));

vi.mock('@/utils/share', () => ({
  canShareText: () => false,
}));

vi.mock('@/services/dictionaries/systemDictionary', () => ({
  isSystemDictionarySupported: () => false,
}));

import AnnotationToolbarCustomizer from '@/components/settings/AnnotationToolbarCustomizer';

afterEach(() => {
  cleanup();
  h.isAndroidApp = false;
  h.saveViewSettings.mockClear();
});

describe('AnnotationToolbarCustomizer on a device that hides some tools', () => {
  it('hides unsupported tools and keeps them in the saved toolbar', () => {
    const { getByText, queryByRole } = render(
      <AnnotationToolbarCustomizer bookKey='test' onBack={() => {}} />,
    );
    expect(queryByRole('button', { name: 'Share' })).toBeNull();
    expect(queryByRole('button', { name: 'System Dictionary' })).toBeNull();
    expect(queryByRole('button', { name: 'Look Up in WordFlow' })).toBeNull();

    fireEvent.click(getByText('Clear all'));
    expect(h.saveViewSettings.mock.lastCall?.[3]).toEqual([
      'share',
      'systemdictionary',
      'wordflow',
    ]);
  });
});

it('moves WordFlow out of and back into the Android toolbar', () => {
  h.isAndroidApp = true;
  const { getByRole } = render(<AnnotationToolbarCustomizer bookKey='test' onBack={() => {}} />);
  fireEvent.click(getByRole('button', { name: 'Look Up in WordFlow' }));
  expect(h.saveViewSettings.mock.lastCall?.[3]).toEqual(['copy', 'share', 'systemdictionary']);

  fireEvent.click(getByRole('button', { name: 'Look Up in WordFlow' }));
  expect(h.saveViewSettings.mock.lastCall?.[3]).toEqual([
    'copy',
    'wordflow',
    'share',
    'systemdictionary',
  ]);
});

it('adds Google Search to an existing toolbar from the available tools', () => {
  const { getByRole } = render(<AnnotationToolbarCustomizer bookKey='test' onBack={() => {}} />);

  fireEvent.click(getByRole('button', { name: 'Google Search' }));

  expect(h.saveViewSettings.mock.lastCall?.[3]).toEqual([
    'copy',
    'googlesearch',
    'share',
    'systemdictionary',
    'wordflow',
  ]);
});
