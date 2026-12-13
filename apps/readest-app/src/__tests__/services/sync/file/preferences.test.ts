import { expect, it } from 'vitest';
import type { FileSyncProvider } from '@/services/sync/file/provider';
import {
  syncPreferenceFiles,
  type Preferences,
  type PreferenceRegisters,
} from '@/services/sync/file/preferences';

function fixture() {
  const files = new Map<string, string>();
  const provider = {
    rootPath: '/backup',
    list: async (dir: string) =>
      [...files.keys()]
        .filter((key) => key.startsWith(dir + '/'))
        .map((path) => ({
          name: path.split('/').at(-1)!,
          path,
          isDirectory: false,
        })),
    readText: async (path: string) => files.get(path) ?? null,
    ensureDir: async () => {},
    writeText: async (path: string, data: string) => {
      files.set(path, data);
    },
  } as unknown as FileSyncProvider;
  const device = (id: string, initial: Preferences) => ({
    id,
    local: initial,
    checkpoint: {} as PreferenceRegisters,
  });
  const sync = async (
    d: ReturnType<typeof device>,
    strategy: 'silent' | 'send' | 'receive' = 'silent',
  ) => {
    d.checkpoint = await syncPreferenceFiles(provider, d.id, strategy, {
      read: () => d.local,
      apply: async (patch) => {
        d.local = { ...d.local, ...patch };
      },
      checkpoint: d.checkpoint,
    });
  };
  return { files, device, sync };
}

it('adopts existing preferences on a new device and merges concurrent independent edits', async () => {
  const { files, device, sync } = fixture();
  const a = device('device-a', { readerThemeMode: 'dark', hoverLookupEnabled: true });
  const b = device('device-b', { readerThemeMode: 'auto', hoverLookupEnabled: false });
  await sync(a);
  await sync(b);
  expect(b.local).toEqual(a.local);

  a.local.readerThemeMode = 'light';
  b.local.hoverLookupEnabled = false;
  await Promise.all([sync(a), sync(b)]);
  await sync(a);
  await sync(b);
  expect(a.local).toEqual({ readerThemeMode: 'light', hoverLookupEnabled: false });
  expect(b.local).toEqual(a.local);
  expect(files.size).toBe(2);
});

it('publishes only allowed fields and honors send-only and receive-only strategies', async () => {
  const { files, device, sync } = fixture();
  const a = device('device-a', {
    readerThemeMode: 'dark',
    syncServerApiToken: 'secret',
  } as Preferences);
  const b = device('device-b', { readerThemeMode: 'auto' });
  await sync(a);
  await sync(b, 'receive');
  expect(b.local.readerThemeMode).toBe('dark');
  expect(files.size).toBe(1);
  expect([...files.values()].join('')).not.toContain('secret');

  const c = device('device-c', { readerThemeMode: 'light' });
  await sync(c, 'send');
  await sync(b, 'receive');
  expect(b.local.readerThemeMode).toBe('light');
});

it('carries a cleared library theme override and leaves damaged remote profiles untouched', async () => {
  const { files, device, sync } = fixture();
  const a = device('device-a', { libraryThemeMode: 'dark' });
  const b = device('device-b', { libraryThemeMode: 'light' });
  await sync(a);
  await sync(b);
  a.local.libraryThemeMode = null;
  await sync(a);
  await sync(b);
  expect(b.local.libraryThemeMode).toBeNull();

  const path = [...files.keys()][0]!;
  files.set(path, '{"version":2,"fields":{}}');
  await expect(sync(b)).rejects.toThrow();
  expect(files.get(path)).toBe('{"version":2,"fields":{}}');
});
