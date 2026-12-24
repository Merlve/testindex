import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';

const STORAGE_KEY = 'shutter_snowfall_pref';

interface StoredSnowfallPref {
  seasonKey: string;
  enabled: boolean;
}

/**
 * Returns true from December 23 through January 2 (inclusive) in local time.
 */
export function isSnowfallSeason(date: Date = new Date()): boolean {
  const month = date.getMonth(); // 0 = Jan, 11 = Dec
  const day = date.getDate();    // 1..31
  return (month === 11 && day >= 23) || (month === 0 && day <= 2);
}

/**
 * Identifies the current seasonal window (e.g. "2026-season" covers Dec 23 2026 - Jan 2 2027).
 * Outside the season, returns "off-YYYY-MM-DD" or "off" so manual toggles stay local without
 * suppressing automatic activation when the next Dec 23 arrives.
 */
function getCurrentSeasonKey(date: Date = new Date()): string {
  const month = date.getMonth();
  const year = date.getFullYear();
  if (month === 11 && date.getDate() >= 23) return `season-${year}`;
  if (month === 0 && date.getDate() <= 2) return `season-${year - 1}`;
  return `off-${year}`;
}

function readInitialEnabled(now: Date = new Date()): boolean {
  const inSeason = isSnowfallSeason(now);
  const seasonKey = getCurrentSeasonKey(now);
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<StoredSnowfallPref>;
      if (parsed && parsed.seasonKey === seasonKey && typeof parsed.enabled === 'boolean') {
        return parsed.enabled;
      }
    }
  } catch {
    // ignore storage errors
  }
  return inSeason;
}

interface SnowfallContextValue {
  enabled: boolean;
  isSeason: boolean;
  toggleSnowfall: () => void;
  setSnowfallEnabled: (value: boolean) => void;
}

const SnowfallContext = createContext<SnowfallContextValue | undefined>(undefined);

export function SnowfallProvider({ children }: { children: React.ReactNode }) {
  const [isSeason, setIsSeason] = useState<boolean>(() => isSnowfallSeason());
  const [seasonKey, setSeasonKey] = useState<string>(() => getCurrentSeasonKey());
  const [enabled, setEnabled] = useState<boolean>(() => readInitialEnabled());

  const persistPref = useCallback((key: string, value: boolean) => {
    try {
      const payload: StoredSnowfallPref = { seasonKey: key, enabled: value };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
  }, []);

  const setSnowfallEnabled = useCallback((value: boolean) => {
    const currentKey = getCurrentSeasonKey();
    setSeasonKey(currentKey);
    setEnabled(value);
    persistPref(currentKey, value);
  }, [persistPref]);

  const toggleSnowfall = useCallback(() => {
    setEnabled(prev => {
      const next = !prev;
      const currentKey = getCurrentSeasonKey();
      setSeasonKey(currentKey);
      persistPref(currentKey, next);
      return next;
    });
  }, [persistPref]);

  // Re-evaluate automatically across midnight boundaries (e.g. entering Dec 23 or leaving Jan 2)
  useEffect(() => {
    const syncSeason = () => {
      const now = new Date();
      const nextInSeason = isSnowfallSeason(now);
      const nextKey = getCurrentSeasonKey(now);
      setIsSeason(nextInSeason);
      if (nextKey !== seasonKey) {
        setSeasonKey(nextKey);
        setEnabled(readInitialEnabled(now));
      }
    };

    const interval = window.setInterval(syncSeason, 60_000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') syncSeason();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [seasonKey]);

  return (
    <SnowfallContext.Provider value={{ enabled, isSeason, toggleSnowfall, setSnowfallEnabled }}>
      {children}
    </SnowfallContext.Provider>
  );
}

export function useSnowfall(): SnowfallContextValue {
  const ctx = useContext(SnowfallContext);
  if (!ctx) {
    throw new Error('useSnowfall must be used within a SnowfallProvider');
  }
  return ctx;
}
