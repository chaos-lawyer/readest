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

export interface WordFlowAnkiSense {
  stableId: string;
  meaning: string;
  contextStableIds: string[];
  paused?: boolean;
  mastered?: boolean;
}

export interface WordFlowEntry {
  stableId: string;
  normalizedTerm: string;
  displayForm: string;
  lemma?: string;
  forms?: string[];
  exactOnly?: boolean;
  language: 'en';
  status: WordFlowStatus;
  isPhrase: number;
  translation?: string;
  definition?: string;
  definitions?: WordFlowDefinitionItem[];
  phonetics?: WordFlowPhonetics;
  customDefinition?: string;
  ankiNoteId?: number | null;
  ankiExampleStableId?: string;
  ankiSenses?: WordFlowAnkiSense[];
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
  matchedForm?: string;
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
  entryStableId?: string;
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

export interface WordFlowColors {
  new: string;
  learning: string;
  recognized: string;
  familiar: string;
  known: string;
}

export const DEFAULT_WORDFLOW_COLORS: WordFlowColors = {
  new: 'rgba(59, 130, 246, 0.25)',
  learning: 'rgba(234, 179, 8, 0.3)',
  recognized: 'rgba(249, 115, 22, 0.3)',
  familiar: 'rgba(34, 197, 94, 0.25)',
  known: 'rgba(148, 163, 184, 0.2)',
};

export const VALID_WORDFLOW_ACCENTS = [
  'teal',
  'cobalt',
  'indigo',
  'amber',
  'rose',
  'slate',
  'custom',
] as const;

export type WordFlowAccentTheme = (typeof VALID_WORDFLOW_ACCENTS)[number];

export interface WordFlowAccentTokenPalette {
  primary: string;
  primaryHover: string;
  primarySoft: string;
  primaryBorder: string;
  primaryRgb: string;
  primaryRing: string;
  primaryInk: string;
}

export interface WordFlowAccentTokens {
  hex: string;
  light: WordFlowAccentTokenPalette;
  dark: WordFlowAccentTokenPalette;
}

export const DEFAULT_WORDFLOW_ACCENT: WordFlowAccentTheme = 'teal';

export function normalizeWordFlowAccent(value: unknown): WordFlowAccentTheme {
  const clean = String(value ?? '')
    .trim()
    .toLowerCase();
  return (VALID_WORDFLOW_ACCENTS as readonly string[]).includes(clean)
    ? (clean as WordFlowAccentTheme)
    : DEFAULT_WORDFLOW_ACCENT;
}

export function sanitizeWordFlowAccentTokens(raw: unknown): WordFlowAccentTokens | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const pick = (pal: unknown): WordFlowAccentTokenPalette | null => {
    if (!pal || typeof pal !== 'object') return null;
    const p = pal as Record<string, unknown>;
    const keys: (keyof WordFlowAccentTokenPalette)[] = [
      'primary',
      'primaryHover',
      'primarySoft',
      'primaryBorder',
      'primaryRgb',
      'primaryRing',
      'primaryInk',
    ];
    const out = {} as WordFlowAccentTokenPalette;
    for (const k of keys) {
      if (typeof p[k] !== 'string' || !String(p[k]).trim()) return null;
      out[k] = String(p[k]).trim();
    }
    return out;
  };
  const light = pick(obj['light']);
  const dark = pick(obj['dark']);
  if (!light || !dark) return null;
  return {
    hex: typeof obj['hex'] === 'string' ? obj['hex'].trim().toLowerCase() : '',
    light,
    dark,
  };
}

export interface WordFlowSettings {
  enabled: boolean;
  highlightNewWords: boolean;
  phraseHighlightEnabled: boolean;
  lemmaMatchingEnabled: boolean;
  hoverLookupEnabled: boolean;
  hoverDelayMs: number;
  maxContextsPerWord: number;
  colors: WordFlowColors;
  colorPreset: string;
  accentTheme: WordFlowAccentTheme;
  accentTokens: WordFlowAccentTokens | null;
  syncServerEnabled: boolean;
  syncServerUrl: string;
  syncServerApiToken: string;
  syncServerBasicAuthUser: string;
  syncServerBasicAuthPass: string;
  syncServerLastSync: string | null;
}

export const DEFAULT_WORDFLOW_SETTINGS: WordFlowSettings = {
  enabled: true,
  highlightNewWords: true,
  phraseHighlightEnabled: true,
  lemmaMatchingEnabled: true,
  hoverLookupEnabled: true,
  hoverDelayMs: 260,
  maxContextsPerWord: 3,
  colors: { ...DEFAULT_WORDFLOW_COLORS },
  colorPreset: 'classic',
  accentTheme: DEFAULT_WORDFLOW_ACCENT,
  accentTokens: null,
  syncServerEnabled: false,
  syncServerUrl: '',
  syncServerApiToken: '',
  syncServerBasicAuthUser: '',
  syncServerBasicAuthPass: '',
  syncServerLastSync: null,
};

export interface DictionaryLookupResult {
  word: string;
  lemma?: string;
  inflections?: string;
  resolvedFromLemma?: string;
  translation: string;
  phonetics: WordFlowPhonetics;
  definitions: WordFlowDefinitionItem[];
  provider: string;
  lookupStatus: 'ok' | 'partial' | 'not_found';
}

export interface EntryMatchResult {
  entry: WordFlowEntry | null;
  matchType: 'exact' | 'lemma' | 'family' | 'none';
  queriedTerm: string;
  matchedTerm: string;
  suggestedLemma: string;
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
