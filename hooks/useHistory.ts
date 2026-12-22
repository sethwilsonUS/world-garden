"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

const STORAGE_KEY = "curio-garden-history";
const LEGACY_KEY = "world-garden-history";
const MAX_ENTRIES = 20;
const isLocal = process.env.NEXT_PUBLIC_LOCAL_MODE === "true";

// A pending auth bridge has no reader. Only a confirmed guest uses null.
export const ArticleReaderContext = createContext<string | null | undefined>(
  isLocal ? null : undefined,
);

export type HistoryEntry = {
  slug: string;
  title: string;
  lastVisitedAt: number;
  lastSectionKey?: string;
  lastSectionIndex?: number | null;
};

const migrateLegacyKey = () => {
  try {
    if (
      !localStorage.getItem(STORAGE_KEY) &&
      localStorage.getItem(LEGACY_KEY)
    ) {
      localStorage.setItem(STORAGE_KEY, localStorage.getItem(LEGACY_KEY)!);
      localStorage.removeItem(LEGACY_KEY);
    }
  } catch {
    // localStorage unavailable
  }
};

function readHistory(key: string | null) {
  if (!key) return null;
  if (isLocal) migrateLegacyKey();
  try {
    return localStorage.getItem(key);
  } catch (error) {
    if (!(error instanceof DOMException)) {
      console.debug("Unable to read this browser's article history.");
    }
    return null;
  }
}

function parseHistory(raw: string | null): HistoryEntry[] {
  if (!raw) return [];
  try {
    const entries = JSON.parse(raw);
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return [];
  }
}

let listeners: Array<() => void> = [];

function subscribe(listener: () => void) {
  listeners = [...listeners, listener];
  return () => {
    listeners = listeners.filter((l) => l !== listener);
  };
}

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function writeHistory(key: string, entries: HistoryEntry[]) {
  try {
    localStorage.setItem(key, JSON.stringify(entries.slice(0, MAX_ENTRIES)));
    emitChange();
  } catch {
    // localStorage unavailable
  }
}

export const useHistory = () => {
  const readerId = useContext(ArticleReaderContext);
  // Pre-migration history on a shared device has no reliable owner. Leave it
  // intact without showing it to a new reader. Local mode has only one reader.
  const key = isLocal
    ? STORAGE_KEY
    : readerId === undefined
      ? null
      : readerId === null
        ? `${STORAGE_KEY}:guest`
        : `${STORAGE_KEY}:owner:${readerId}`;
  const raw = useSyncExternalStore(
    subscribe,
    () => readHistory(key),
    () => null,
  );
  const entries = useMemo(() => parseHistory(raw), [raw]);

  const recordVisit = useCallback(
    (slug: string, title: string) => {
      if (!key) return;
      const prev = parseHistory(readHistory(key));
      const existing = prev.find((entry) => entry.slug === slug);
      const filtered = prev.filter((e) => e.slug !== slug);
      writeHistory(key, [
        { ...existing, slug, title, lastVisitedAt: Date.now() },
        ...filtered,
      ]);
    },
    [key],
  );

  const updateProgress = useCallback(
    (slug: string, sectionKey: string, sectionIndex: number | null) => {
      if (!key) return;
      const prev = parseHistory(readHistory(key));
      if (!prev.some((entry) => entry.slug === slug)) return;
      writeHistory(
        key,
        prev.map((e) =>
          e.slug === slug
            ? {
                ...e,
                lastSectionKey: sectionKey,
                lastSectionIndex: sectionIndex,
              }
            : e,
        ),
      );
    },
    [key],
  );

  const getProgress = useCallback(
    (slug: string): HistoryEntry | undefined => {
      return entries.find((e) => e.slug === slug);
    },
    [entries],
  );

  const clearHistory = useCallback(() => {
    if (!key) return;
    try {
      localStorage.removeItem(key);
      emitChange();
    } catch {
      // localStorage unavailable
    }
  }, [key]);

  return {
    readerId,
    entries,
    recordVisit,
    updateProgress,
    getProgress,
    clearHistory,
  } as const;
};

// ArticleView is keyed by slug. Snapshot progress for the opening reader once,
// before recording the visit, so ongoing playback never changes the prompt.
export function useArticleVisit(slug: string, title?: string) {
  const { readerId, getProgress, recordVisit } = useHistory();
  const [openingReader, setOpeningReader] = useState(readerId);
  const [previousVisit, setPreviousVisit] = useState<HistoryEntry | null>();
  if (openingReader === undefined && readerId !== undefined) {
    setOpeningReader(readerId);
  }
  const sameReader = readerId !== undefined && readerId === openingReader;
  if (sameReader && title && previousVisit === undefined) {
    setPreviousVisit(getProgress(slug) ?? null);
  }

  useEffect(() => {
    if (sameReader && title) recordVisit(slug, title);
  }, [sameReader, recordVisit, slug, title]);
  return sameReader ? previousVisit : null;
}
