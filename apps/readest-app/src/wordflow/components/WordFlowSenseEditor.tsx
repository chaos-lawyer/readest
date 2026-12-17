import { X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  type AnkiAllocation,
  captureAnkiExample,
  extractSyncServerConfig,
  requestAnkiAllocation,
} from '../syncServer';
import type { WordFlowContext, WordFlowEntry, WordFlowSettings } from '../types';

export const WordFlowSenseEditor = ({
  open,
  settings,
  entry,
  contexts,
  currentSentence,
  initialContextId,
  onSaveCurrent,
  onAllocationUpdated,
  onClose,
}: {
  open: boolean;
  settings: WordFlowSettings;
  entry: WordFlowEntry | null;
  contexts: WordFlowContext[];
  currentSentence: string;
  initialContextId?: string;
  onSaveCurrent: () => Promise<void>;
  onAllocationUpdated?: (allocation: AnkiAllocation) => void;
  onClose: () => void;
}) => {
  const canonicalIds = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [allocation, setAllocation] = useState<AnkiAllocation>();
  const [selectedId, setSelectedId] = useState<string | undefined>(initialContextId);
  const [target, setTarget] = useState('new');
  const [meaningInput, setMeaningInput] = useState('');
  const examples = contexts.filter((context) => context.stableId && context.sentence.trim());
  const currentExample = examples.find(
    (context) => context.sentence.trim() === currentSentence.trim(),
  );
  const currentId = currentExample?.stableId || examples[0]?.stableId || '';
  const selected =
    examples.find((context) => context.stableId === selectedId)?.stableId || currentId;
  const unassigned = allocation?.unassignedContextIds || [];

  const resolveTarget = (next: AnkiAllocation | undefined, contextId: string) => {
    if (!contextId) return 'new';
    const canonical = canonicalIds.current.get(contextId) || contextId;
    return next?.assignments[canonical] || 'new';
  };

  useEffect(() => {
    if (initialContextId) {
      setSelectedId(initialContextId);
      setTarget(resolveTarget(allocation, initialContextId));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialContextId]);

  useEffect(() => {
    if (!open || !entry) return;
    let cancelled = false;
    setBusy(true);
    setNotice('加载义项…');
    void (async () => {
      try {
        const result = await requestAnkiAllocation(extractSyncServerConfig(settings), entry);
        if (cancelled) return;
        setAllocation(result.allocation);
        setTarget(resolveTarget(result.allocation, initialContextId || selected));
        if (result.allocation) {
          onAllocationUpdated?.(result.allocation);
        }
        setNotice(
          result.allocation || result.code === 'entry_not_synced' ? '' : result.message || '',
        );
      } catch {
        if (!cancelled) setNotice('加载义项失败，请重试');
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, entry?.stableId]);

  if (
    !open ||
    !entry ||
    !settings.syncServerEnabled ||
    !settings.syncServerUrl ||
    (!examples.length && !currentSentence)
  ) {
    return null;
  }

  const showAllocation = (next?: AnkiAllocation, contextId = selected) => {
    setAllocation(next);
    setTarget(resolveTarget(next, contextId));
    if (next) onAllocationUpdated?.(next);
  };

  const save = async () => {
    if (!entry || busy || !selected) return;
    const context = examples.find((example) => example.stableId === selected);
    if (!context) return;
    const meaning = meaningInput.trim();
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
      let result = await requestAnkiAllocation(config, entry, body);
      if (result.code === 'entry_not_synced' || result.code === 'example_not_synced') {
        result = await captureAnkiExample(config, entry, context, body);
        if (result.contextStableId) canonicalIds.current.set(selected, result.contextStableId);
      }
      if (!result.allocation) {
        if (result.code === 'assignment_changed') {
          const latest = await requestAnkiAllocation(config, entry);
          showAllocation(latest.allocation);
        }
        setNotice(result.message || '例句分配失败');
        return;
      }
      showAllocation(
        result.allocation,
        result.allocation.assignments[canonicalIds.current.get(selected) || selected]
          ? selected
          : '',
      );
      setMeaningInput('');
      setNotice('已保存，等待 Anki 同步');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };

  const showLastUnassignedWarning =
    !!target &&
    unassigned.length === 1 &&
    unassigned[0] === (canonicalIds.current.get(selected) || selected);

  return (
    <div className='wf-sense-panel'>
      <div className='wf-sense-panel-head'>
        <span className='wf-lookup-section-label'>分配例句到义项</span>
        <button
          type='button'
          className='wf-sense-close-btn'
          onClick={onClose}
          title='收起'
          aria-label='收起分配例句'
        >
          <X size={13} />
        </button>
      </div>

      {!!currentSentence && !currentExample && (
        <button
          type='button'
          className='wf-lookup-btn-quiet wf-sense-save-current'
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
          先保存当前例句
        </button>
      )}

      {!!examples.length && (
        <form
          className='wf-sense-form'
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {examples.length > 1 && (
            <select
              aria-label='选择例句'
              className='wf-sense-control'
              value={selected}
              onChange={(event) => {
                const nextId = event.target.value;
                setSelectedId(nextId);
                setTarget(resolveTarget(allocation, nextId));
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
          )}

          <div className='wf-sense-row'>
            <select
              aria-label='分配到'
              className='wf-sense-control wf-sense-target'
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            >
              <option value='new'>+ 新建义项</option>
              <option value=''>未分配（普通卡）</option>
              {allocation?.senses.map((sense) => (
                <option value={sense.stableId} key={sense.stableId}>
                  {sense.meaning}
                </option>
              ))}
            </select>
            {target !== 'new' && (
              <button
                type='submit'
                className='wf-lookup-btn-primary wf-sense-submit'
                disabled={busy || !selected}
              >
                保存
              </button>
            )}
          </div>

          {target === 'new' && (
            <div className='wf-sense-row'>
              <input
                name='meaning'
                aria-label='义项释义'
                placeholder='输入特别义项释义…'
                className='wf-sense-control wf-sense-target'
                value={meaningInput}
                onChange={(event) => setMeaningInput(event.target.value)}
                maxLength={240}
                required
              />
              <button
                type='submit'
                className='wf-lookup-btn-primary wf-sense-submit'
                disabled={busy || !selected || !meaningInput.trim()}
              >
                保存
              </button>
            </div>
          )}

          {showLastUnassignedWarning && (
            <p className='wf-sense-warning'>
              最后一条未分配例句移走后，普通 Anki 卡及其复习历史会删除。
            </p>
          )}
        </form>
      )}

      {notice && (
        <div role='status' className='wf-sense-notice'>
          {notice}
        </div>
      )}
    </div>
  );
};
