import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Logs the user out after a period without any interaction.
 *
 * The last activity time is kept in localStorage, so the timeout also counts
 * while the app is closed, minimised or the phone is locked, and stays in sync
 * across browser tabs.
 */

export const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const IDLE_WARNING_MS = 60 * 1000; // warn during the last minute
const LAST_ACTIVITY_KEY = 'distributor_last_activity';
const WRITE_THROTTLE_MS = 10 * 1000;
const CHECK_INTERVAL_MS = 5 * 1000;
const ACTIVITY_EVENTS = ['mousedown', 'mousemove', 'keydown', 'touchstart', 'scroll', 'wheel'] as const;

export const markActivity = () => {
  try {
    localStorage.setItem(LAST_ACTIVITY_KEY, String(Date.now()));
  } catch {
    // storage unavailable: ignore
  }
};

const readLastActivity = (): number | null => {
  try {
    const v = Number(localStorage.getItem(LAST_ACTIVITY_KEY));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
};

/** True if a saved session has been idle longer than the timeout (checked at app start). */
export const isSessionExpired = (timeoutMs = IDLE_TIMEOUT_MS) => {
  const last = readLastActivity();
  return last !== null && Date.now() - last >= timeoutMs;
};

export const clearActivity = () => {
  try {
    localStorage.removeItem(LAST_ACTIVITY_KEY);
  } catch {
    // ignore
  }
};

/**
 * @returns seconds left before logout while in the warning window, otherwise null,
 *          plus a function to keep the session alive.
 */
export const useIdleLogout = (enabled: boolean, onTimeout: () => void, timeoutMs = IDLE_TIMEOUT_MS) => {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const lastWriteRef = useRef(0);
  const onTimeoutRef = useRef(onTimeout);
  onTimeoutRef.current = onTimeout;

  const stayActive = useCallback(() => {
    lastWriteRef.current = Date.now();
    markActivity();
    setSecondsLeft(null);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setSecondsLeft(null);
      return;
    }

    if (readLastActivity() === null) markActivity();

    const check = () => {
      const last = readLastActivity() ?? Date.now();
      const remaining = timeoutMs - (Date.now() - last);
      if (remaining <= 0) {
        setSecondsLeft(null);
        clearActivity();
        onTimeoutRef.current();
      } else if (remaining <= IDLE_WARNING_MS) {
        setSecondsLeft(Math.ceil(remaining / 1000));
      } else {
        setSecondsLeft(null);
      }
    };

    const onActivity = () => {
      const now = Date.now();
      if (now - lastWriteRef.current < WRITE_THROTTLE_MS) return;
      lastWriteRef.current = now;
      markActivity();
      setSecondsLeft(null);
    };

    // Re-check right away when the app comes back (timers pause in the background)
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };

    ACTIVITY_EVENTS.forEach(ev => window.addEventListener(ev, onActivity, { passive: true }));
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    const timer = window.setInterval(check, CHECK_INTERVAL_MS);
    check();

    return () => {
      ACTIVITY_EVENTS.forEach(ev => window.removeEventListener(ev, onActivity));
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
      window.clearInterval(timer);
    };
  }, [enabled, timeoutMs]);

  return { secondsLeft, stayActive };
};
