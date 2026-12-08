import clsx from 'clsx';
import dynamic from 'next/dynamic';
import React, { useCallback, useEffect, useState } from 'react';

import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore, useBookData, useBookConfig } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { NotebookTab, useNotebookStore } from '@/store/notebookStore';
import { useAIChatStore } from '@/store/aiChatStore';
import { useTranslation } from '@/hooks/useTranslation';
import { useThemeStore } from '@/store/themeStore';
import { useEnv } from '@/context/EnvContext';
import { isTauriAppPlatform } from '@/services/environment';
import { useSwipeToDismiss } from '@/hooks/useSwipeToDismiss';
import { usePanelResize } from '@/hooks/usePanelResize';
import { usePanelPresence } from '@/hooks/usePanelPresence';
import { eventDispatcher } from '@/utils/event';
import { BookNote } from '@/types/book';
import { getBookDirFromLanguage } from '@/utils/book';
import { getPanelHorizontalInsetStyle, getPanelTopInset } from '@/utils/insets';
import { nextBooknoteStamp } from '@/utils/booknoteStamp';
import { Overlay } from '@/components/Overlay';
import { saveSysSettings } from '@/helpers/settings';
import useShortcuts from '@/hooks/useShortcuts';
import {
  flushNotebookDocument,
  useNotebookDocumentCoordinator,
} from '../../hooks/useNotebookDocumentCoordinator';
import AIAssistant from './AIAssistant';
import { BookAssistant } from './BookAssistant';
import DictionaryView from './DictionaryView';
import NotebookHeader from './Header';
import NotebookEditor from './NotebookEditor';
import NotebookTabNavigation from './NotebookTabNavigation';

const XRayView = dynamic(() => import('./XRayView'), { ssr: false });

const MIN_NOTEBOOK_WIDTH = 0.15;
const MAX_NOTEBOOK_WIDTH = 0.45;

const Notebook: React.FC = () => {
  const _ = useTranslation();
  const { envConfig, appService } = useEnv();
  const { settings } = useSettingsStore();
  const { updateAppTheme, safeAreaInsets, systemUIVisible, statusBarHeight, isIPhoneDuo } =
    useThemeStore();
  const { sideBarBookKey, setSideBarVisible, setSearchBarVisible, clearBooknotesNav } =
    useSidebarStore();
  const {
    notebookWidth,
    isNotebookVisible,
    isNotebookPinned,
    notebookActiveTab,
    getNotebookWidth,
    setNotebookWidth,
    setNotebookVisible,
    setNotebookPin,
    toggleNotebookPin,
    setNotebookActiveTab,
  } = useNotebookStore();
  const getConfig = useBookDataStore((s) => s.getConfig);
  const setConfig = useBookDataStore((s) => s.setConfig);
  const updateBooknotes = useBookDataStore((s) => s.updateBooknotes);
  const saveConfig = useBookDataStore((s) => s.saveConfig);
  const { getViewSettings } = useReaderStore();
  const activeConversationId = useAIChatStore((state) => state.activeConversationId);
  const assistantSelection = useNotebookStore((state) => state.assistantSelection);
  const [showReedy, setShowReedy] = useState(false);
  const aiSettings = settings.aiSettings;
  const reedy = isTauriAppPlatform() && aiSettings?.enabled && aiSettings.reedy?.enabled;
  const useReedy = reedy && showReedy && !assistantSelection;

  useEffect(() => {
    // Opening again or asking from a selection starts with the book assistant.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!isNotebookVisible || assistantSelection) setShowReedy(false);
  }, [isNotebookVisible, assistantSelection]);

  useNotebookDocumentCoordinator(sideBarBookKey);

  // As the sidebar decides it: a sheet on a phone-width window, and on a
  // tablet a panel that can pin beside the page (#7730).
  const isMobile = window.innerWidth < 640;
  const [isFullHeightInMobile, setIsFullHeightInMobile] = useState(isMobile);

  const hideNotebook = useCallback(() => {
    if (sideBarBookKey) void flushNotebookDocument(sideBarBookKey);
    setNotebookVisible(false);
    setIsFullHeightInMobile(isMobile);
  }, [isMobile, setNotebookVisible, sideBarBookKey]);

  const {
    panelRef: notebookRef,
    overlayRef,
    panelHeight: notebookHeight,
    handleVerticalDragStart,
  } = useSwipeToDismiss(hideNotebook, (data) => setIsFullHeightInMobile(data.clientY < 44));

  const handleHideNotebookShortcut = useCallback(() => {
    if (!isNotebookVisible || isNotebookPinned) return false;
    hideNotebook();
    return true;
  }, [hideNotebook, isNotebookPinned, isNotebookVisible]);

  useShortcuts({ onEscape: handleHideNotebookShortcut }, [handleHideNotebookShortcut]);

  const isEink =
    (sideBarBookKey ? getViewSettings(sideBarBookKey)?.isEink : undefined) ??
    settings.globalViewSettings?.isEink;

  useEffect(() => {
    if (isNotebookVisible) updateAppTheme(isEink ? 'base-100' : 'base-200');
  }, [isNotebookVisible, isEink, updateAppTheme]);

  // Only a visibility change resets the color: an e-ink change while hidden
  // must not repaint over an open sidebar.
  useEffect(() => {
    if (isNotebookVisible) {
      overlayRef.current = document.querySelector('.overlay') as HTMLDivElement | null;
    } else {
      updateAppTheme('base-100');
      overlayRef.current = null;
    }
  }, [isNotebookVisible, overlayRef, updateAppTheme]);

  useEffect(() => {
    setNotebookWidth(settings.globalReadSettings.notebookWidth);
    // As the sidebar does, a phone opens the book without the pinned panel over it.
    const pinned = !isMobile && settings.globalReadSettings.isNotebookPinned;
    setNotebookPin(pinned);
    setNotebookVisible(pinned);
    if (settings.globalReadSettings.notebookActiveTab) {
      setNotebookActiveTab(settings.globalReadSettings.notebookActiveTab);
    }
    // The settings store only hydrates the Notebook store when this panel mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onNavigate = () => {
      if (!useNotebookStore.getState().isNotebookPinned) hideNotebook();
    };
    eventDispatcher.on('navigate', onNavigate);
    return () => eventDispatcher.off('navigate', onNavigate);
  }, [hideNotebook]);

  const handleNotebookResize = (newWidth: string) => {
    setNotebookWidth(newWidth);
    settings.globalReadSettings.notebookWidth = newWidth;
  };

  const handleTogglePin = () => {
    toggleNotebookPin();
    // As the sidebar does: an unpinned Notebook would float over the page.
    if (isNotebookPinned) hideNotebook();
    const globalReadSettings = settings.globalReadSettings;
    saveSysSettings(envConfig, 'globalReadSettings', {
      ...globalReadSettings,
      isNotebookPinned: !isNotebookPinned,
    });
  };

  const handleTabChange = (tab: NotebookTab) => {
    setNotebookActiveTab(tab);
    saveSysSettings(envConfig, 'globalReadSettings', {
      ...settings.globalReadSettings,
      notebookActiveTab: tab,
    });
  };

  const handleOpenAnnotations = () => {
    if (!sideBarBookKey) return;
    setSearchBarVisible(false);
    clearBooknotesNav(sideBarBookKey);
    const config = getConfig(sideBarBookKey);
    if (config) {
      setConfig(sideBarBookKey, {
        viewSettings: { ...config.viewSettings, sideBarTab: 'annotations' },
      });
    }
    setSideBarVisible(true);
    if (isMobile) hideNotebook();
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[data-annotations-heading]')?.focus();
    });
  };

  const handleDeleteExcerpt = (excerpt: BookNote) => {
    if (!sideBarBookKey) return;
    const config = getConfig(sideBarBookKey);
    if (!config?.booknotes) return;
    const booknotes = config.booknotes.map((note) =>
      note.id === excerpt.id && note.type === 'excerpt'
        ? { ...note, deletedAt: nextBooknoteStamp(note) }
        : note,
    );
    const updatedConfig = updateBooknotes(sideBarBookKey, booknotes);
    if (updatedConfig) void saveConfig(envConfig, sideBarBookKey, updatedConfig, settings);
  };

  const { handleResizeStart: handleDragStart, handleResizeKeyDown: handleDragKeyDown } =
    usePanelResize({
      side: 'end',
      minWidth: MIN_NOTEBOOK_WIDTH,
      maxWidth: MAX_NOTEBOOK_WIDTH,
      getWidth: getNotebookWidth,
      onResize: handleNotebookResize,
    });

  const bookData = useBookData(sideBarBookKey);
  const bookConfig = useBookConfig(sideBarBookKey);
  const viewSettings = sideBarBookKey ? getViewSettings(sideBarBookKey) : undefined;
  const disablePanelAnimation = Boolean(viewSettings?.isEink || isNotebookPinned);
  const { shouldRender: shouldRenderNotebook, isEntered: isNotebookEntered } = usePanelPresence(
    isNotebookVisible,
    disablePanelAnimation,
  );

  useEffect(() => {
    if (isNotebookVisible && notebookRef.current) {
      notebookRef.current.style.transform = '';
      notebookRef.current.style.transition = '';
    }
  }, [isNotebookVisible, notebookRef]);

  if (!sideBarBookKey) return null;
  const excerptNotes = (bookConfig?.booknotes ?? [])
    .filter((note) => note.type === 'excerpt' && note.text && !note.deletedAt)
    .sort((a, b) => a.createdAt - b.createdAt);
  if (!bookData?.bookDoc) return null;
  const languageDir = getBookDirFromLanguage(bookData.bookDoc.metadata.language);

  return shouldRenderNotebook ? (
    <>
      {!isNotebookPinned && (
        <Overlay
          className={clsx(
            'z-[45]',
            viewSettings?.isEink ? '' : 'bg-black/50 sm:bg-black/20',
            !disablePanelAnimation && 'transition-opacity duration-200 ease-out',
            !disablePanelAnimation &&
              (isNotebookEntered ? 'opacity-100' : 'pointer-events-none opacity-0'),
          )}
          onDismiss={hideNotebook}
        />
      )}
      <div
        ref={notebookRef}
        className={clsx(
          'notebook-container right-0 flex min-w-60 select-none flex-col',
          disablePanelAnimation
            ? 'full-height font-sans text-base font-normal transition-[padding-top] duration-300 sm:text-sm'
            : 'full-height font-sans text-base font-normal transition-[transform,padding-top] duration-200 ease-out will-change-transform sm:text-sm',
          !disablePanelAnimation &&
            (isNotebookEntered ? 'translate-x-0' : 'pointer-events-none translate-x-full'),
          viewSettings?.isEink ? 'bg-base-100' : 'bg-base-200',
          appService?.hasRoundedWindow && 'rounded-window-top-right rounded-window-bottom-right',
          isNotebookPinned ? 'z-20' : 'z-[45] shadow-2xl',
          // Physical edge: the notebook sits on the right whatever the book's `dir`.
          viewSettings?.isEink && 'border-base-content border-l',
        )}
        role='group'
        aria-label={_('Notebook')}
        aria-hidden={!isNotebookVisible || undefined}
        dir={viewSettings?.rtl && languageDir === 'rtl' ? 'rtl' : 'ltr'}
        style={{
          width: isMobile ? '100%' : notebookWidth,
          maxWidth: isMobile ? '100%' : `${MAX_NOTEBOOK_WIDTH * 100}%`,
          position: isMobile ? 'fixed' : isNotebookPinned ? 'relative' : 'absolute',
          paddingTop: `${getPanelTopInset({
            isMobile,
            isFullHeightInMobile,
            systemUIVisible,
            statusBarHeight,
            safeAreaInsets,
          })}px`,
          // iPhone Duo's status-bar strip reports as a large left/right inset
          // (#6307). A side panel is only padded on its screen edge (right).
          ...getPanelHorizontalInsetStyle(safeAreaInsets, isIPhoneDuo, isMobile, 'right'),
        }}
      >
        <style jsx>{`
          @media (max-width: 640px) {
            .notebook-container {
              border-top-left-radius: 16px;
              border-top-right-radius: 16px;
            }
          }
        `}</style>
        <div
          className={clsx(
            'drag-bar absolute -left-2 top-0 h-full w-0.5 cursor-col-resize bg-transparent p-2',
            isMobile && 'hidden',
          )}
          role='slider'
          tabIndex={0}
          aria-label={_('Resize Notebook')}
          aria-orientation='horizontal'
          aria-valuenow={parseFloat(notebookWidth)}
          onMouseDown={handleDragStart}
          onTouchStart={handleDragStart}
          onKeyDown={handleDragKeyDown}
        />
        <div className='shrink-0'>
          {isMobile && (
            <div
              role='slider'
              tabIndex={0}
              aria-label={_('Resize Notebook')}
              aria-orientation='vertical'
              aria-valuenow={notebookHeight.current}
              className='drag-handle flex h-6 max-h-6 min-h-6 w-full cursor-row-resize items-center justify-center'
              onMouseDown={handleVerticalDragStart}
              onTouchStart={handleVerticalDragStart}
            >
              <div className='bg-base-content/50 h-1 w-10 rounded-full' />
            </div>
          )}
          <NotebookHeader
            bookKey={sideBarBookKey}
            activeTab={notebookActiveTab}
            isPinned={isNotebookPinned}
            isFullScreenMobile={isMobile && isFullHeightInMobile}
            handleClose={hideNotebook}
            handleTogglePin={handleTogglePin}
          />
        </div>
        {notebookActiveTab === 'ai' ? (
          <div className='flex min-h-0 flex-1 flex-col'>
            {!aiSettings?.enabled ? (
              <div className='flex h-full items-center justify-center p-4'>
                <p className='text-base-content/70 text-sm'>{_('Enable AI in Settings')}</p>
              </div>
            ) : useReedy ? (
              <AIAssistant key={activeConversationId ?? 'new'} bookKey={sideBarBookKey} />
            ) : (
              <BookAssistant key={sideBarBookKey} bookKey={sideBarBookKey} settings={aiSettings} />
            )}
            {reedy && !assistantSelection && (
              <button
                type='button'
                className='btn btn-ghost btn-sm self-end'
                onClick={() => setShowReedy(!showReedy)}
              >
                {useReedy ? _('Book Assistant') : _('Reedy Retrieval (Beta)')}
              </button>
            )}
          </div>
        ) : notebookActiveTab === 'dictionary' ? (
          <DictionaryView />
        ) : notebookActiveTab === 'xray' ? (
          <XRayView key={sideBarBookKey} bookKey={sideBarBookKey} />
        ) : (
          <NotebookEditor
            bookKey={sideBarBookKey}
            handleOpenAnnotations={handleOpenAnnotations}
            excerpts={excerptNotes}
            onDeleteExcerpt={handleDeleteExcerpt}
          />
        )}
        <div
          className='shrink-0'
          style={{ paddingBottom: `${(safeAreaInsets?.bottom || 0) / 2}px` }}
        >
          <NotebookTabNavigation activeTab={notebookActiveTab} onTabChange={handleTabChange} />
        </div>
      </div>
    </>
  ) : null;
};

export default Notebook;
