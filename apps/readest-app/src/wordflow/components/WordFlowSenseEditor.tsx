import { useState } from 'react';
import { extractSyncServerConfig, saveAnkiSense } from '../syncServer';
import type { WordFlowContext, WordFlowSettings } from '../types';

export const WordFlowSenseEditor = ({
  settings,
  entryId,
  contexts,
  currentSentence,
}: {
  settings: WordFlowSettings;
  entryId: string;
  contexts: WordFlowContext[];
  currentSentence: string;
}) => {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const examples = contexts.filter((context) => context.stableId && context.sentence.trim());
  if (!settings.syncServerEnabled || !settings.syncServerUrl || !examples.length) return null;
  const selected =
    examples.find((context) => context.sentence.trim() === currentSentence.trim()) || examples[0]!;

  return (
    <details className='px-1 py-1 text-sm'>
      <summary className='cursor-pointer'>添加 Anki 义项卡</summary>
      <form
        className='mt-2 grid gap-2'
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          const form = event.currentTarget;
          const data = new FormData(form);
          const meaning = String(data.get('meaning') || '').trim();
          if (!meaning) return;
          setBusy(true);
          setNotice('保存中…');
          try {
            await saveAnkiSense(
              extractSyncServerConfig(settings),
              entryId,
              String(data.get('context') || ''),
              meaning,
            );
            form.reset();
            setNotice('已保存，等待 Anki 同步');
          } catch (error) {
            setNotice(error instanceof Error ? error.message : '保存失败，请重试');
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className='grid min-w-0 gap-1'>
          <span>例句</span>
          <select
            name='context'
            className='select select-sm eink-bordered w-full min-w-0'
            defaultValue={selected.stableId}
            required
          >
            {examples.map((context) => (
              <option key={context.stableId} value={context.stableId}>
                {context.sentence}
              </option>
            ))}
          </select>
        </label>
        <label className='grid gap-1'>
          <span>该用法的释义</span>
          <input
            name='meaning'
            className='input input-sm eink-bordered w-full'
            maxLength={240}
            required
          />
        </label>
        <div className='flex items-center gap-2'>
          <button type='submit' className='btn btn-sm btn-contrast' disabled={busy}>
            保存义项卡
          </button>
          <span role='status'>{notice}</span>
        </div>
      </form>
    </details>
  );
};
