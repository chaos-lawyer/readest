import { useState } from 'react';
import { getContextsForEntry, getEntryByTerm } from '../storage';
import { useWordFlowStore } from '../store';
import { type AnkiAllocation, extractSyncServerConfig, requestAnkiAllocation } from '../syncServer';
import type { WordFlowContext, WordFlowEntry, WordFlowSettings } from '../types';

export const WordFlowSenseEditor = ({
  settings,
  entry,
  contexts,
  currentSentence,
  onSaveCurrent,
}: {
  settings: WordFlowSettings;
  entry: WordFlowEntry | null;
  contexts: WordFlowContext[];
  currentSentence: string;
  onSaveCurrent: () => Promise<void>;
}) => {
  const syncServerNow = useWordFlowStore((state) => state.syncServerNow);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [allocation, setAllocation] = useState<AnkiAllocation>();
  const [selectedId, setSelectedId] = useState<string>();
  const [target, setTarget] = useState('new');
  const examples = contexts.filter((context) => context.stableId && context.sentence.trim());
  const currentExample = examples.find(
    (context) => context.sentence.trim() === currentSentence.trim(),
  );
  const currentId = currentExample?.stableId || '';
  const selected =
    examples.find((context) => context.stableId === selectedId)?.stableId || currentId;
  const unassigned = allocation?.unassignedContextIds || [];

  if (
    !settings.syncServerEnabled ||
    !settings.syncServerUrl ||
    (!examples.length && !currentSentence)
  ) {
    return null;
  }

  const showAllocation = (next?: AnkiAllocation, contextId = selected) => {
    setAllocation(next);
    setTarget(next?.assignments[contextId] || 'new');
  };

  const load = async () => {
    if (!entry || busy) return;
    setBusy(true);
    setNotice('加载义项…');
    try {
      const result = await requestAnkiAllocation(extractSyncServerConfig(settings), entry.stableId);
      showAllocation(result.allocation);
      setNotice(
        result.allocation || result.code === 'entry_not_synced' ? '' : result.message || '',
      );
    } catch {
      setNotice('加载义项失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const save = async (form: HTMLFormElement) => {
    if (!entry || busy || !selected) return;
    const context = examples.find((example) => example.stableId === selected);
    if (!context) return;
    const meaning = String(new FormData(form).get('meaning') || '').trim();
    if (target === 'new' && !meaning) return;
    setBusy(true);
    setNotice('保存中…');
    try {
      const config = extractSyncServerConfig(settings);
      const body = {
        contextStableIds: [selected],
        targetSenseId: target && target !== 'new' ? target : undefined,
        meaning: target === 'new' ? meaning : undefined,
        revision: allocation?.revision,
      };
      let result = await requestAnkiAllocation(config, entry.stableId, body);
      if (result.code === 'entry_not_synced' || result.code === 'example_not_synced') {
        await syncServerNow({ silent: true });
        const refreshed = await getEntryByTerm(entry.normalizedTerm);
        if (refreshed) {
          const saved = (await getContextsForEntry(refreshed.stableId)).find(
            (example) => example.sentence === context.sentence,
          );
          if (saved) {
            result = await requestAnkiAllocation(config, refreshed.stableId, {
              ...body,
              contextStableIds: [saved.stableId],
            });
            setSelectedId(saved.stableId);
          }
        }
      }
      if (!result.allocation) {
        if (result.code === 'assignment_changed') {
          const latest = await requestAnkiAllocation(config, entry.stableId);
          showAllocation(latest.allocation);
        }
        setNotice(result.message || '例句分配失败');
        return;
      }
      showAllocation(
        result.allocation,
        result.allocation.assignments[selected] ? selected : undefined,
      );
      form.reset();
      setNotice('已保存，等待 Anki 同步');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  return (
    <details
      className='px-1 py-1 text-sm'
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
      }}
    >
      <summary className='cursor-pointer'>分配例句</summary>
      {!!currentSentence && !currentExample && (
        <button
          type='button'
          className='btn btn-sm btn-ghost mt-2'
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onSaveCurrent();
              setNotice('');
            } catch {
              setNotice('保存例句失败，请重试');
            } finally {
              setBusy(false);
            }
          }}
        >
          保存当前例句
        </button>
      )}
      {!!examples.length && (
        <form
          className='mt-2 grid gap-2'
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <label className='grid min-w-0 gap-1'>
            <span>例句</span>
            <select
              className='select select-sm eink-bordered w-full min-w-0'
              value={selected}
              onChange={(event) => {
                setSelectedId(event.target.value);
                setTarget(allocation?.assignments[event.target.value] || 'new');
              }}
              required
            >
              <option value=''>选择例句</option>
              {examples.map((context) => (
                <option key={context.stableId} value={context.stableId}>
                  {context.sentence}
                </option>
              ))}
            </select>
          </label>
          <label className='grid min-w-0 gap-1'>
            <span>分配到</span>
            <select
              className='select select-sm eink-bordered w-full'
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value='new'>新建义项</option>
              <option value=''>未分配</option>
              {allocation?.senses.map((sense) => (
                <option value={sense.stableId} key={sense.stableId}>
                  {sense.meaning}
                </option>
              ))}
            </select>
          </label>
          {target === 'new' && (
            <label className='grid gap-1'>
              <span>释义</span>
              <input
                name='meaning'
                className='input input-sm eink-bordered w-full'
                maxLength={240}
                required
              />
            </label>
          )}
          {!!target && unassigned.length === 1 && unassigned[0] === selected && (
            <p className='text-xs'>最后一条未分配例句移走后，普通 Anki 卡及其复习历史会删除。</p>
          )}
          <button
            type='submit'
            className='btn btn-sm btn-contrast justify-self-start'
            disabled={busy}
          >
            保存分配
          </button>
        </form>
      )}
      {notice && <div role='status'>{notice}</div>}
    </details>
  );
};
