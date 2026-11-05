import { redirect } from 'next/navigation';
import { getAuth } from '@/lib/auth/guard';

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  redirect((await getAuth()) ? '/dashboard' : '/login');
}
