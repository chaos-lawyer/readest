import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import * as CFI from 'foliate-js/epubcfi.js';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { getBookProgress } from '@/store/readerProgressStore';
import { useAIChatStore } from '@/store/aiChatStore';
import { useNotebookStore } from '@/store/notebookStore';
import { saveSysSettings } from '@/helpers/settings';
import { answerBookQuestion, type ReadingMode } from '@/services/ai/bookAssistant/answer';
import { createBookContext, type BookPassage } from '@/services/ai/bookAssistant/bookContext';
import type { AIMessage, AISettings } from '@/services/ai/types';

const SOURCE_MARKER = /\[(S\d+)\]/g;
const control = 'btn btn-sm btn-ghost min-h-9';

function SourceText({
  text,
  sources,
  navigate,
}: {
  text: string;
  sources: Record<string, BookPassage>;
  navigate: (cfi: string) => void;
}) {
  // Only references issued from this turn can become navigation links.
  // Markdown links supplied by the model are rendered as plain text.
  const markdown = text.replace(SOURCE_MARKER, (marker, id: string) =>
    sources[id] ? `[${id}](#book-source-${id})` : marker,
  );
  return (
    <Markdown
      components={{
        a: ({ href, children }) => {
          const id = /^#book-source-(S\d+)$/.exec(href ?? '')?.[1];
          const source = id ? sources[id] : undefined;
          return source ? (
            <button
              type='button'
              title={source.title || source.text.slice(0, 100)}
              className='mx-0.5 font-semibold underline underline-offset-2'
              onClick={() => navigate(source.cfi)}
            >
              {children}
            </button>
          ) : (
            <span>{children}</span>
          );
        },
        img: () => null,
      }}
    >
      {markdown}
    </Markdown>
  );
}

interface RunningTurn {
  controller: AbortController;
  conversationId?: string;
}

export function BookAssistant({ bookKey, settings }: { bookKey: string; settings: AISettings }) {
  const _ = useTranslation();
  const { appService, envConfig } = useEnv();
  const chat = useAIChatStore();
  const { loadConversations } = chat;
  const book = useBookDataStore((state) => state.getBookData(bookKey)?.book);
  const bookHash = book?.hash ?? bookKey.split('-')[0] ?? '';
  const attachment = useNotebookStore((state) => state.assistantSelection);
  const selection = attachment?.bookKey === bookKey ? attachment.selection : undefined;
  const clearSelection = () => useNotebookStore.getState().setAssistantSelection(null);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const turn = useRef<RunningTurn | null>(null);
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<ReadingMode>('general');
  const [busy, setBusy] = useState(false);
  const [streaming, setStreaming] = useState('');
  const [streamSources, setStreamSources] = useState<Record<string, BookPassage>>({});
  const [error, setError] = useState('');
  const activeId = chat.currentBookHash === bookHash ? chat.activeConversationId : null;
  const history = activeId ? chat.messages : [];
  const lastQuestion = history.findLast((message) => message.role === 'user');
  const loading = chat.isLoadingHistory || chat.currentBookHash !== bookHash;

  useEffect(() => {
    void loadConversations(bookHash);
    return () => turn.current?.controller.abort();
  }, [bookHash, loadConversations]);
  useEffect(() => {
    if (!selection) return;
    draftRef.current?.focus();
  }, [selection]);
  useEffect(() => {
    const run = turn.current;
    if (run?.conversationId && run.conversationId !== activeId) run.controller.abort();
  }, [activeId]);
  useEffect(() => {
    const viewport = scrollRef.current;
    if (
      viewport &&
      (!busy || viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 200)
    ) {
      viewport.scrollTop = viewport.scrollHeight;
    }
  }, [streaming, history.length, activeId, busy]);

  const navigate = (cfi: string) => {
    const notebook = useNotebookStore.getState();
    if (!notebook.isNotebookPinned) notebook.setNotebookVisible(false);
    useReaderStore.getState().getView(bookKey)?.goTo(cfi, { focus: true });
  };

  const resetComposer = () => {
    setDraft('');
    clearSelection();
    setError('');
  };

  const reportError = (err: unknown) => {
    setError(
      err instanceof Error ? err.message : _('The AI Assistant could not complete the request.'),
    );
  };

  const run = async (retry?: AIMessage) => {
    const question = retry?.content ?? draft.trim();
    if (!question || turn.current || loading) return;
    const view = useReaderStore.getState().getView(bookKey);
    const data = useBookDataStore.getState().getBookData(bookKey);
    if (!view || !data?.bookDoc) {
      setError(_('Open a book to use the AI Assistant.'));
      return;
    }
    const progress = getBookProgress(bookKey);
    const currentCfi = progress?.location;
    const currentIndex = progress?.index ?? 0;
    const session: RunningTurn = {
      controller: new AbortController(),
      conversationId: activeId ?? undefined,
    };
    turn.current = session;
    setBusy(true);
    setError('');
    setStreaming('');
    setStreamSources({});
    let finalText = '';
    let sources: Record<string, BookPassage> = {};
    const entry = retry ? history.at(-1) : undefined;
    const replace = entry?.role === 'assistant' ? entry : undefined;
    const originalSelection = retry ? retry.selection : selection;
    try {
      const resolved = currentCfi ? await view.resolveNavigation(currentCfi) : undefined;
      const context = createBookContext({
        book: data.bookDoc,
        view,
        currentHref: progress?.sectionHref,
        currentIndex,
        currentCfi,
        readingEnd: resolved?.anchor,
        spoilerProtection: settings.spoilerProtection,
        notes: data.config?.booknotes,
      });
      const attached = await context.selection(originalSelection);
      session.controller.signal.throwIfAborted();
      const conversationId = activeId ?? (await chat.createConversation(bookHash, question));
      session.conversationId = conversationId;
      if (!retry) {
        await chat.addMessage({
          conversationId,
          content: question,
          role: 'user',
          selection: attached,
          readingMode: mode,
        });
        resetComposer();
      }
      session.controller.signal.throwIfAborted();
      await answerBookQuestion({
        settings,
        bookTitle: book?.title ?? '',
        currentTitle: progress?.sectionLabel,
        currentCfi,
        selection: attached,
        mode: retry?.readingMode ?? mode,
        context,
        question,
        history: retry ? history.slice(0, history.indexOf(retry)) : history,
        signal: session.controller.signal,
        onText: (value) => {
          finalText = value;
          setStreaming(value);
        },
        onSources: (value) => {
          sources = value;
          setStreamSources(value);
        },
      });
      if (!finalText.trim() && !session.controller.signal.aborted) {
        setError(_('The AI provider returned an empty reply.'));
      }
    } catch (err) {
      if (!session.controller.signal.aborted) reportError(err);
    } finally {
      try {
        if (finalText.trim() && session.conversationId) {
          const keys = Array.from(finalText.matchAll(SOURCE_MARKER), (match) => match[1]!);
          await chat.addMessage(
            {
              conversationId: session.conversationId,
              content: finalText,
              role: 'assistant',
              sources: Object.fromEntries(
                keys.filter((id) => sources[id]).map((id) => [id, sources[id]!]),
              ),
              readingLimit:
                settings.spoilerProtection && currentCfi
                  ? CFI.collapse(currentCfi, true)
                  : undefined,
            },
            replace,
          );
        }
      } catch (err) {
        reportError(err);
      }
      turn.current = null;
      setBusy(false);
      setStreaming('');
    }
  };

  const remove = async () => {
    if (activeId && (await appService?.ask(_('Delete this conversation?')))) {
      try {
        await chat.deleteConversation(activeId);
        resetComposer();
      } catch (err) {
        reportError(err);
      }
    }
  };

  return (
    <div className='flex min-h-0 flex-1 select-text flex-col' aria-busy={busy}>
      <div className='border-base-300 flex flex-wrap items-center gap-1 border-b px-3 py-2'>
        <select
          aria-label={_('Conversations')}
          value={activeId ?? ''}
          disabled={busy || loading}
          className='select select-sm eink-bordered min-w-24 flex-1'
          onChange={(event) => {
            resetComposer();
            void chat.setActiveConversation(event.target.value || null);
          }}
        >
          <option value=''>{_('New conversation')}</option>
          {chat.currentBookHash === bookHash &&
            chat.conversations.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title}
              </option>
            ))}
        </select>
        <button
          type='button'
          disabled={busy || !activeId}
          className={control}
          onClick={() => {
            resetComposer();
            chat.clearActiveConversation();
          }}
        >
          {_('New')}
        </button>
        <button
          type='button'
          disabled={busy || !activeId}
          className={control}
          onClick={() => void remove()}
        >
          {_('Delete')}
        </button>
      </div>

      <div
        ref={scrollRef}
        className='min-h-0 flex-1 space-y-3 overflow-y-auto p-3'
        role='log'
        aria-label={_('Conversation')}
      >
        {!history.length && !busy && !loading && (
          <p className='text-base-content/70'>
            {_('Ask about a passage, a chapter, or the whole book.')}
          </p>
        )}
        {history.map((message) => (
          <article
            key={message.id}
            dir='auto'
            className={
              message.role === 'user'
                ? 'eink-bordered bg-base-300/50 rounded-lg p-2'
                : 'space-y-2 break-words'
            }
          >
            {message.selection && (
              <blockquote className='border-base-content/40 mb-1 border-s-2 ps-2 text-xs'>
                {message.selection.text}
              </blockquote>
            )}
            {message.role === 'user' ? (
              <p className='whitespace-pre-wrap'>{message.content}</p>
            ) : (
              <SourceText
                text={message.content}
                sources={message.sources ?? {}}
                navigate={navigate}
              />
            )}
          </article>
        ))}
        {busy &&
          (streaming ? (
            <article dir='auto' className='space-y-2 break-words'>
              <SourceText text={streaming} sources={streamSources} navigate={navigate} />
            </article>
          ) : (
            <p role='status'>{_('Reading the book…')}</p>
          ))}
        {chat.historyError && !loading && <p role='alert'>{_('Could not load conversations.')}</p>}
        {error && (
          <p
            role='alert'
            className='eink-bordered border-error/40 rounded-lg border p-2 break-words'
          >
            {error}
          </p>
        )}
      </div>

      <form
        className='border-base-300 space-y-2 border-t px-3 py-2'
        onSubmit={(event) => {
          event.preventDefault();
          void run();
        }}
      >
        <div className='flex flex-wrap items-center gap-2'>
          <select
            aria-label={_('Reading mode')}
            value={mode}
            disabled={busy}
            onChange={(event) => setMode(event.target.value as ReadingMode)}
            className='select select-sm eink-bordered w-auto max-w-full'
          >
            <option value='general'>{_('General reading')}</option>
            <option value='language'>{_('Language learning')}</option>
            <option value='analysis'>{_('In-depth reading')}</option>
          </select>
          <label className='flex min-h-9 items-center gap-2 text-xs'>
            <input
              type='checkbox'
              className='toggle toggle-sm'
              checked={settings.spoilerProtection}
              disabled={busy}
              onChange={(event) => {
                void saveSysSettings(envConfig, 'aiSettings', {
                  ...settings,
                  spoilerProtection: event.target.checked,
                });
              }}
            />
            {_('Spoiler protection')}
          </label>
        </div>
        {selection && (
          <div className='eink-bordered flex items-center justify-between gap-2 rounded-md p-1'>
            <blockquote dir='auto' className='line-clamp-2 break-words text-xs'>
              {selection.text}
            </blockquote>
            <button type='button' className={control} onClick={clearSelection}>
              {_('Remove')}
            </button>
          </div>
        )}
        <textarea
          ref={draftRef}
          className='textarea eink-bordered w-full resize-y text-base sm:text-sm'
          aria-label={_('Question for AI Assistant')}
          placeholder={_('Ask about this book')}
          rows={2}
          maxLength={3000}
          dir='auto'
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void run();
            }
          }}
        />
        <div className='flex flex-wrap justify-end gap-1'>
          {!busy && lastQuestion && (
            <button
              type='button'
              className={control}
              disabled={loading}
              onClick={() => void run(lastQuestion)}
            >
              {_('Regenerate')}
            </button>
          )}
          {busy ? (
            <button
              type='button'
              className='btn btn-contrast btn-sm'
              onClick={() => turn.current?.controller.abort()}
            >
              {_('Stop')}
            </button>
          ) : (
            <button
              type='submit'
              className='btn btn-contrast btn-sm'
              disabled={loading || !draft.trim()}
            >
              {_('Send')}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
