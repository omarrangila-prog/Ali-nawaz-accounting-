import { useEffect, useRef, useState } from 'react';

/**
 * Tells whoever is entering data that the internet is off — and that this is
 * fine: entries are kept on this device and sync by themselves when it returns.
 * Shows a short "back online" line too, so the switch back is not silent.
 *
 * Besides the browser's online/offline events it re-checks every few seconds:
 * Firefox, after a page is reloaded while offline, comes back online without
 * firing the event, which left the notice stuck on "Offline".
 */
export function OfflineNotice() {
  const [online, setOnline] = useState(() => navigator.onLine);
  const [justBack, setJustBack] = useState(false);
  const last = useRef(navigator.onLine);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const now = navigator.onLine;
      if (now === last.current) return;
      last.current = now;
      setOnline(now);
      clearTimeout(timer);
      if (now) {
        setJustBack(true);
        timer = setTimeout(() => setJustBack(false), 6000);
      } else {
        setJustBack(false);
      }
    };
    window.addEventListener('online', check);
    window.addEventListener('offline', check);
    const poll = setInterval(check, 3000);
    return () => {
      window.removeEventListener('online', check);
      window.removeEventListener('offline', check);
      clearInterval(poll);
      clearTimeout(timer);
    };
  }, []);

  if (online && !justBack) return null;
  return (
    <div className={online ? 'offline-notice back' : 'offline-notice'} role="status">
      {online
        ? 'Back online — entries made offline are syncing now.'
        : 'Offline — you can keep working. Entries are saved on this device and sync automatically when the internet returns.'}
    </div>
  );
}
