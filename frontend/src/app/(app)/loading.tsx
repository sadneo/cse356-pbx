import { Spinner } from '@/components/spinner';

/** Shown in the main column while the next dashboard page is streaming in. */
export default function DashboardLoading() {
  return (
    <div
      className="flex min-h-[50vh] items-center justify-center"
      role="status"
      aria-label="Loading"
    >
      <Spinner className="h-9 w-9" />
      <span className="sr-only">Loading</span>
    </div>
  );
}
