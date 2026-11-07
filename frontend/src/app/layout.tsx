import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { NoticeProvider } from '@/components/notice';
import './globals.css';

export const metadata: Metadata = {
  title: 'Hosted PBX demo',
  description: 'Cloud phone and IVR for small businesses.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <NoticeProvider>{children}</NoticeProvider>
      </body>
    </html>
  );
}
