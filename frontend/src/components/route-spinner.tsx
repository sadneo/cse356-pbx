'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Spinner } from './spinner';

const SHOW_AFTER_MS = 80;
const GIVE_UP_MS = 12_000;

/**
 * Covers the main column with a spinner as soon as an in-app link is clicked, and hides it
 * when the destination path is on screen. Instant cached navigations never flash because
 * the overlay waits a beat before appearing.
 *
 * Listen in the capture phase: Next.js `Link` calls `preventDefault` on the bubble, which
 * would otherwise make a document listener think the click was cancelled.
 */
export function RouteSpinner() {
  const pathname = usePathname();
  const [intent, setIntent] = useState(false);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    setIntent(false);
    setVisible(false);
  }, [pathname]);

  useEffect(() => {
    function onClick(event: MouseEvent): void {
      if (event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as HTMLElement | null)?.closest('a');
      if (!anchor) return;
      if (anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:')) {
        return;
      }
      let url: URL;
      try {
        url = new URL(href, window.location.href);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      if (url.pathname === window.location.pathname && url.search === window.location.search) {
        return;
      }
      setIntent(true);
    }
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, []);

  useEffect(() => {
    if (!intent) return;
    const show = window.setTimeout(() => setVisible(true), SHOW_AFTER_MS);
    const giveUp = window.setTimeout(() => {
      setIntent(false);
      setVisible(false);
    }, GIVE_UP_MS);
    return () => {
      window.clearTimeout(show);
      window.clearTimeout(giveUp);
    };
  }, [intent]);

  if (!visible) return null;

  return (
    <div
      className="absolute inset-0 z-10 flex items-center justify-center bg-slate-50/70"
      role="status"
      aria-live="polite"
      aria-label="Loading"
    >
      <Spinner className="h-9 w-9" />
      <span className="sr-only">Loading</span>
    </div>
  );
}
