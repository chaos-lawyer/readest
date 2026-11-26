export const WF_STATUS = {
  IGNORED: -1,
  UNSAVED_NEW: 0,
  LEARNING: 1,
  RECOGNIZED: 2,
  FAMILIAR: 3,
  KNOWN: 4,
} as const;

export type WordFlowStatus = (typeof WF_STATUS)[keyof typeof WF_STATUS];

export const WF_STATUS_LABELS: Record<WordFlowStatus, string> = {
  [WF_STATUS.IGNORED]: '忽略',
  [WF_STATUS.UNSAVED_NEW]: '未收录',
  [WF_STATUS.LEARNING]: '生词',
  [WF_STATUS.RECOGNIZED]: '模糊',
  [WF_STATUS.FAMILIAR]: '熟悉',
  [WF_STATUS.KNOWN]: '已知',
};

export const WF_BACKUP_SCHEMA = 'wordflow-backup';
export const WF_BACKUP_VERSION = 5;

export interface WordFlowPhonetics {
  us?: string;
  uk?: string;
  audioUs?: string;
  audioUk?: string;
}

export interface WordFlowDefinitionItem {
  partOfSpeech?: string;
  domain?: string;
  meaning?: string;
  definitions?: string[];
}

export interface WordFlowEntry {
  stableId: string;
  normalizedTerm: string;
  displayForm: string;
  lemma?: string;
  forms?: string[];
  language: 'en';
  status: WordFlowStatus;
  isPhrase: number;
  translation?: string;
  definition?: string;
  definitions?: WordFlowDefinitionItem[];
  phonetics?: WordFlowPhonetics;
  customDefinition?: string;
  ankiNoteId?: number | null;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number;
  [key: string]: unknown;
}

export interface WordFlowContext {
  stableId: string;
  entryStableId: string;
  sourceStableId?: string | null;
  sentence: string;
  translation?: string;
  sentenceTranslation?: string;
  sourceTitle?: string;
  sourceUrl?: string;
  fingerprint: string;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface WordFlowSource {
  stableId: string;
  sourceKey: string;
  title?: string;
  url?: string;
  createdAt: number;
  updatedAt: number;
  [key: string]: unknown;
}

export interface WordFlowTombstone {
  stableId: string;
  entityType: string;
  deletedAt: number;
}

export interface WordFlowBackupV5 {
  schema: typeof WF_BACKUP_SCHEMA;
  version: typeof WF_BACKUP_VERSION;
  exportedAt: string;
  entries: WordFlowEntry[];
  sources: WordFlowSource[];
  contexts: WordFlowContext[];
  clozeItems: Record<string, unknown>[];
  clozeAttempts: Record<string, unknown>[];
  clozeSessions: Record<string, unknown>[];
  deletedTombstones: WordFlowTombstone[];
  settings?: Record<string, unknown>;
}

export interface WordFlowSettings {
  enabled: boolean;
  highlightNewWords: boolean;
  hoverLookupEnabled: boolean;
  hoverDelayMs: number;
  nasDictEnabled: boolean;
  nasDictUrl: string;
  nasDictToken: string;
  gdriveClientId: string;
  gdriveAccessToken: string;
  gdriveEmail: string;
  gdriveLastSync: string | null;
  webdavUrl: string;
  webdavUsername: string;
  webdavPassword: string;
  webdavLastSync: string | null;
  ankiConnectUrl: string;
  ankiDeckName: string;
  ankiBasicAuthUser: string;
  ankiBasicAuthPass: string;
  ankiApiKey: string;
  ankiAutoSyncEnabled: boolean;
  ankiAutoWebSync: boolean;
  ankiLastSync: string | null;
  sentenceTranslationEnabled: boolean;
  sentenceTranslationProvider: 'google' | 'ai';
  aiTranslationUrl: string;
  aiTranslationApiKey: string;
  aiTranslationModel: string;
}

export const DEFAULT_WORDFLOW_SETTINGS: WordFlowSettings = {
  enabled: true,
  highlightNewWords: true,
  hoverLookupEnabled: true,
  hoverDelayMs: 260,
  nasDictEnabled: false,
  nasDictUrl: '',
  nasDictToken: '',
  gdriveClientId: '',
  gdriveAccessToken: '',
  gdriveEmail: '',
  gdriveLastSync: null,
  webdavUrl: '',
  webdavUsername: '',
  webdavPassword: '',
  webdavLastSync: null,
  ankiConnectUrl: 'http://127.0.0.1:8765',
  ankiDeckName: 'WordFlow',
  ankiBasicAuthUser: '',
  ankiBasicAuthPass: '',
  ankiApiKey: '',
  ankiAutoSyncEnabled: false,
  ankiAutoWebSync: true,
  ankiLastSync: null,
  sentenceTranslationEnabled: true,
  sentenceTranslationProvider: 'google',
  aiTranslationUrl: '',
  aiTranslationApiKey: '',
  aiTranslationModel: 'gpt-4o-mini',
};

export interface DictionaryLookupResult {
  word: string;
  translation: string;
  phonetics: WordFlowPhonetics;
  definitions: WordFlowDefinitionItem[];
  provider: string;
  lookupStatus: 'ok' | 'partial' | 'not_found';
}

export interface LookupAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ActiveLookupRequest {
  term: string;
  displayForm: string;
  sentence: string;
  bookTitle: string;
  bookKey: string;
  trigger?: 'hover' | 'click';
  anchorRect?: LookupAnchorRect;
}
