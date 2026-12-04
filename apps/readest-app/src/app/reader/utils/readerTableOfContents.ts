import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSidebarStore } from '@/store/sidebarStore';

export const openReaderTableOfContents = (bookKey: string, toggle = false) => {
  const { getConfig, setConfig } = useBookDataStore.getState();
  const config = getConfig(bookKey);
  const sidebar = useSidebarStore.getState();

  if (
    toggle &&
    sidebar.isSideBarVisible &&
    sidebar.sideBarBookKey === bookKey &&
    config?.viewSettings?.sideBarTab === 'toc'
  ) {
    if (!sidebar.isSideBarPinned) sidebar.setSideBarVisible(false);
    return;
  }

  if (config?.viewSettings) {
    setConfig(bookKey, { viewSettings: { ...config.viewSettings, sideBarTab: 'toc' } });
  }
  sidebar.setSideBarBookKey(bookKey);
  sidebar.setSearchBarVisible(false);
  useReaderStore.getState().setHoveredBookKey('');
  sidebar.setSideBarVisible(true);
};
