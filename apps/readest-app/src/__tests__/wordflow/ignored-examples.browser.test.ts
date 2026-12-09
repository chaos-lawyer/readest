import { expect, it } from 'vitest';
import {
  exportBackupV5,
  getContextsForEntry,
  importBackupV5,
  saveWordEntry,
  updateContextTranslation,
} from '@/wordflow/storage';
import { WF_STATUS } from '@/wordflow/types';

it('removes existing examples on ignore and rejects examples from old backups', async () => {
  const original = await saveWordEntry({
    term: 'harbor',
    status: WF_STATUS.LEARNING,
    sentence: 'We returned to the harbor.',
  });
  const oldBackup = await exportBackupV5();
  const ignored = await saveWordEntry({
    term: 'harbor',
    status: WF_STATUS.IGNORED,
    sentence: 'The harbor was quiet.',
  });
  expect(ignored.savedContext).toBeNull();
  expect(ignored.contextNeedsTranslation).toBe(false);
  expect(await getContextsForEntry(ignored.entry.stableId)).toEqual([]);
  await importBackupV5({ ...oldBackup, entries: [ignored.entry] });
  expect(await getContextsForEntry(ignored.entry.stableId)).toEqual([]);
  expect(
    await updateContextTranslation(
      original.savedContext!.stableId,
      'We returned to the harbor.',
      '我们回到了港口。',
    ),
  ).toBeNull();
});
