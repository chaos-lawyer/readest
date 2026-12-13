import { z } from 'zod';
import type { SyncStrategy } from './engine';
import { ancestorsOf, buildBasePath } from './layout';
import { FileSyncError, type FileSyncProvider } from './provider';

const themeMode = z.enum(['auto', 'light', 'dark', 'ambient']);
const themeColor = z.enum([
  'default',
  'gray',
  'sepia',
  'grass',
  'cherry',
  'sky',
  'solarized',
  'gruvbox',
  'nord',
  'contrast',
  'sunset',
]);
const preferenceSchema = z.object({
  readerThemeMode: themeMode,
  readerThemeColor: themeColor,
  libraryThemeMode: themeMode.nullable(),
  libraryThemeColor: themeColor.nullable(),
  uiLanguage: z
    .string()
    .max(64)
    .regex(/^[a-zA-Z0-9-]*$/),
  defaultFontSize: z.number().min(1).max(120),
  lineHeight: z.number().min(1).max(3),
  showHeader: z.boolean(),
  showFooter: z.boolean(),
  showStickyProgressBar: z.boolean(),
  progressStyle: z.enum(['percentage', 'fraction', 'reference']),
  wordFlowEnabled: z.boolean(),

  highlightNewWords: z.boolean(),
  phraseHighlightEnabled: z.boolean(),
  lemmaMatchingEnabled: z.boolean(),
  hoverLookupEnabled: z.boolean(),
  hoverDelayMs: z.number().int().min(0).max(5000),
});
type Values = z.infer<typeof preferenceSchema>;
type Key = keyof Values;
export type Preferences = Partial<Values>;
const keys = Object.keys(preferenceSchema.shape) as Key[];
const devicePattern = /^[a-zA-Z0-9-]{1,64}$/;
const registerSchema = z.object({
  value: z.unknown(),
  stamp: z.number().int().min(0).max(8_000_000_000_000),
  writer: z.string().regex(devicePattern),
});
type Register = { value: Values[Key]; stamp: number; writer: string };
export type PreferenceRegisters = Partial<Record<Key, Register>>;
const fileSchema = z.object({ version: z.literal(1), fields: z.record(z.string(), z.unknown()) });

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const cleanPreferences = (value: unknown): Preferences =>
  Object.fromEntries(
    keys.flatMap((key) => {
      const parsed = preferenceSchema.shape[key].safeParse(record(value)[key]);
      return parsed.success ? [[key, parsed.data]] : [];
    }),
  ) as Preferences;

export function cleanRegisters(value: unknown): PreferenceRegisters {
  const input = record(value);
  const fields: PreferenceRegisters = {};
  for (const key of keys) {
    const parsed = registerSchema.safeParse(input[key]);
    if (!parsed.success) continue;
    const field = preferenceSchema.shape[key].safeParse(parsed.data.value);
    if (!field.success) continue;
    fields[key] = { ...parsed.data, value: field.data };
  }
  return fields;
}

function newer(a?: Register, b?: Register) {
  if (!a || !b) return a ?? b;
  if (a.stamp !== b.stamp) return a.stamp > b.stamp ? a : b;
  return a.writer > b.writer ? a : b;
}

interface LocalPreferences {
  read(): Preferences;
  apply(patch: Preferences): Promise<void>;
  checkpoint: PreferenceRegisters;
}

/**
 * Each device writes its own file. Concurrent writes to different fields
 * therefore survive on providers without conditional PUT.
 */
export async function syncPreferenceFiles(
  provider: FileSyncProvider,
  deviceId: string,
  strategy: SyncStrategy,
  local: LocalPreferences,
): Promise<PreferenceRegisters> {
  if (!devicePattern.test(deviceId)) throw new Error('Invalid preference sync device ID');
  const dir = buildBasePath(provider.rootPath) + '/preferences';
  const files = await provider.list(dir).catch((error: unknown) => {
    if (error instanceof FileSyncError && error.code === 'NOT_FOUND') return [];
    throw error;
  });
  const remote: PreferenceRegisters = {};
  let own: PreferenceRegisters = {};
  const filename = deviceId + '.json';
  const profiles = files.filter(
    ({ isDirectory, name }) =>
      !isDirectory && name.endsWith('.json') && devicePattern.test(name.slice(0, -5)),
  );
  if (profiles.length > 128) throw new Error('Too many preference sync profiles');
  for (const { name } of profiles) {
    const raw = await provider.readText(dir + '/' + name);
    if (raw === null) continue;
    if (raw.length > 32768) throw new Error('Preference sync profile is too large');
    const fields = cleanRegisters(fileSchema.parse(JSON.parse(raw)).fields);
    if (name === filename) own = fields;
    for (const key of keys) {
      const winner = newer(fields[key], remote[key]);
      if (winner) remote[key] = winner;
    }
  }

  const before = cleanPreferences(local.read());
  const checkpoint = cleanRegisters(local.checkpoint);
  const stamp = Math.max(
    Date.now(),
    ...keys.map((key) => Math.max(remote[key]?.stamp ?? 0, checkpoint[key]?.stamp ?? 0) + 1),
  );
  const next: PreferenceRegisters = {};
  const published = { ...own };
  let write = false;
  for (const key of keys) {
    const value = before[key];
    if (value === undefined) continue;
    const previous = checkpoint[key];
    const other = remote[key];
    if (strategy === 'receive') {
      if (other) next[key] = other;
      continue;
    }

    const alreadyWritten = own[key];
    let candidate = previous;
    if ((previous && previous.value !== value) || (!previous && (!other || strategy === 'send'))) {
      candidate =
        alreadyWritten?.value === value && (!previous || alreadyWritten.stamp > previous.stamp)
          ? alreadyWritten
          : { value, stamp: previous || other ? stamp : 0, writer: deviceId };
    }
    if (!candidate && !other) continue;
    if (strategy === 'send' && !candidate) continue;
    const winner = strategy === 'send' ? candidate : newer(candidate, other);
    if (!winner) continue;
    next[key] = winner;
    if (winner !== other && (!other || newer(winner, other) === winner)) {
      published[key] = winner;
      write = true;
    }
  }
  if (write) {
    const path = dir + '/' + filename;
    await provider.ensureDir(ancestorsOf(path));
    await provider.writeText(path, JSON.stringify({ version: 1, fields: published }));
  }

  const after = cleanPreferences(local.read());
  const patch: [Key, Values[Key]][] = [];
  for (const key of keys) {
    const entry = next[key];
    if (!entry) continue;
    if (before[key] !== after[key]) {
      // Leave an edit made during transfer dirty for the next pass.
      next[key] = { ...entry, value: before[key]! };
    } else if (strategy !== 'send' && after[key] !== entry.value) {
      patch.push([key, entry.value]);
    }
  }
  if (patch.length) await local.apply(Object.fromEntries(patch) as Preferences);
  return { ...checkpoint, ...next };
}
