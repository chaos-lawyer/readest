import { useSidebarStore } from '@/store/sidebarStore';
import { useNotebookStore } from '@/store/notebookStore';
import { useReaderStore } from '@/store/readerStore';
import type { AssistantSelection } from '@/services/ai/bookAssistant/bookContext';

export function openBookAssistant(bookKey: string, selection?: AssistantSelection) {
  const sidebar = useSidebarStore.getState();
  const notebook = useNotebookStore.getState();
  sidebar.setSideBarBookKey(bookKey);
  if (!sidebar.isSideBarPinned) sidebar.setSideBarVisible(false);
  useReaderStore.getState().setHoveredBookKey('');
  notebook.setAssistantSelection(selection ? { bookKey, selection } : null);
  notebook.setNotebookActiveTab('ai');
  notebook.setNotebookVisible(true);
}
