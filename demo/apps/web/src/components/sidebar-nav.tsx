'use client';

import Link, { useLinkStatus } from 'next/link';
import { usePathname } from 'next/navigation';
import { Spinner } from './spinner';

export interface NavItem {
  href: string;
  label: string;
  /** Small counter shown next to the label, for example unread voicemail. */
  badge?: number;
}

export function SidebarNav({ items }: { items: NavItem[] }) {
  const pathname = usePathname();

  return (
    <nav className="space-y-1" aria-label="Main">
      {items.map((item) => {
        // The overview must not stay highlighted on every sub page.
        const active =
          item.href === '/dashboard' ? pathname === item.href : pathname.startsWith(item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={`flex items-center justify-between rounded-md px-3 py-2 text-sm font-medium ${
              active ? 'bg-indigo-50 text-indigo-700' : 'text-slate-700 hover:bg-slate-100'
            }`}
          >
            <span>{item.label}</span>
            <NavTrailing badge={item.badge} />
          </Link>
        );
      })}
    </nav>
  );
}

/** Must live under `Link` so `useLinkStatus` sees the navigation that this item started. */
function NavTrailing({ badge }: { badge?: number }) {
  const { pending } = useLinkStatus();
  if (pending) return <Spinner className="h-4 w-4" />;
  if (!badge) return null;
  return <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-xs text-white">{badge}</span>;
}
