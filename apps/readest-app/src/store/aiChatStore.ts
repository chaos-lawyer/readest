import { create } from 'zustand';
import { AIConversation, AIMessage } from '@/services/ai/types';
import { aiStore } from '@/services/ai/storage/aiStore';

interface AIChatState {
  activeConversationId: string | null;
  conversations: AIConversation[];
  messages: AIMessage[];
  isLoadingHistory: boolean;
  historyError: boolean;
  currentBookHash: string | null;

  loadConversations: (bookHash: string) => Promise<void>;
  setActiveConversation: (id: string | null) => Promise<void>;
  createConversation: (bookHash: string, title: string) => Promise<string>;
  addMessage: (
    message: Omit<AIMessage, 'id' | 'createdAt'>,
    replacing?: AIMessage,
  ) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  clearActiveConversation: () => void;
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

let selectionVersion = 0;

export const useAIChatStore = create<AIChatState>((set, get) => ({
  activeConversationId: null,
  conversations: [],
  messages: [],
  isLoadingHistory: false,
  historyError: false,
  currentBookHash: null,

  loadConversations: async (bookHash: string) => {
    const state = get();
    if (
      state.currentBookHash === bookHash &&
      (state.conversations.length || state.isLoadingHistory)
    )
      return;
    if (state.currentBookHash !== bookHash) {
      selectionVersion++;
      set({
        currentBookHash: bookHash,
        activeConversationId: null,
        messages: [],
        conversations: [],
      });
    }
    set({ isLoadingHistory: true, historyError: false });
    try {
      const conversations = await aiStore.getConversations(bookHash);
      if (get().currentBookHash === bookHash) set({ conversations });
    } catch {
      if (get().currentBookHash === bookHash) set({ historyError: true });
    } finally {
      if (get().currentBookHash === bookHash) set({ isLoadingHistory: false });
    }
  },

  setActiveConversation: async (id) => {
    const version = ++selectionVersion;
    if (!id) {
      set({
        activeConversationId: null,
        messages: [],
        isLoadingHistory: false,
        historyError: false,
      });
      return;
    }
    set({ isLoadingHistory: true, historyError: false });
    try {
      const messages = await aiStore.getMessages(id);
      if (version === selectionVersion) set({ activeConversationId: id, messages });
    } catch {
      if (version === selectionVersion)
        set({ activeConversationId: id, messages: [], historyError: true });
    } finally {
      if (version === selectionVersion) set({ isLoadingHistory: false });
    }
  },

  createConversation: async (bookHash: string, title: string) => {
    const version = ++selectionVersion;
    const id = generateId();
    const now = Date.now();
    const conversation: AIConversation = {
      id,
      bookHash,
      title: title.slice(0, 50) || 'New conversation',
      createdAt: now,
      updatedAt: now,
    };
    await aiStore.saveConversation(conversation);
    const conversations = await aiStore.getConversations(bookHash);
    if (version === selectionVersion)
      set({
        conversations,
        activeConversationId: id,
        messages: [],
        currentBookHash: bookHash,
      });
    return id;
  },

  addMessage: async (message, replacing) => {
    const fullMessage: AIMessage = {
      ...message,
      id: replacing?.id ?? generateId(),
      createdAt: replacing?.createdAt ?? Date.now(),
    };
    const bookHash = await aiStore.saveConversationMessage(fullMessage);
    if (!bookHash) return;
    if (get().activeConversationId === message.conversationId) {
      set((state) => ({
        messages: replacing
          ? state.messages.map((item) => (item.id === replacing.id ? fullMessage : item))
          : [...state.messages, fullMessage],
      }));
    }
    const conversations = await aiStore.getConversations(bookHash);
    if (get().currentBookHash === bookHash) set({ conversations });
  },

  deleteConversation: async (id: string) => {
    const bookHash = get().currentBookHash;
    await aiStore.deleteConversation(id);
    if (get().activeConversationId === id) get().clearActiveConversation();
    if (bookHash) {
      const conversations = await aiStore.getConversations(bookHash);
      if (get().currentBookHash === bookHash) set({ conversations });
    }
  },

  renameConversation: async (id: string, title: string) => {
    const { currentBookHash } = get();
    await aiStore.updateConversationTitle(id, title);

    if (currentBookHash) {
      const conversations = await aiStore.getConversations(currentBookHash);
      if (get().currentBookHash === currentBookHash) set({ conversations });
    }
  },

  clearActiveConversation: () => {
    selectionVersion++;
    set({ activeConversationId: null, messages: [], isLoadingHistory: false, historyError: false });
  },
}));
