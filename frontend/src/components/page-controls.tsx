import Link from "next/link";
import { PAGE_SIZES, listPageHref } from "@/lib/pagination";
import { buttonClass } from "./ui";

/**
 * Page size (10 / 25 / 50) plus previous/next. Newest-first lists use Newer/Older;
 * name-sorted lists use Previous/Next.
 */
export function PageControls({
  pathname,
  query,
  page,
  pageSize,
  total,
  noun,
  labels = "newer",
}: {
  pathname: string;
  query: URLSearchParams;
  page: number;
  pageSize: number;
  total: number;
  noun: string;
  labels?: "newer" | "pages";
}) {
  if (total <= 0) return null;

  const pages = Math.max(1, Math.ceil(total / pageSize));
  const href = (nextPage: number, nextSize: number) =>
    listPageHref(pathname, query, { page: nextPage, size: nextSize });
  const previous = labels === "newer" ? "Newer" : "Previous";
  const next = labels === "newer" ? "Older" : "Next";

  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600">
      <span>
        Page {page} of {pages} · {total} {noun}
      </span>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-1" role="group" aria-label="Rows per page">
          {PAGE_SIZES.map((size) =>
            size === pageSize ? (
              <span
                key={size}
                className="rounded-md bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700"
              >
                {size}
              </span>
            ) : (
              <Link
                key={size}
                href={href(1, size)}
                className="rounded-md px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100"
              >
                {size}
              </Link>
            ),
          )}
          <span className="text-xs text-slate-400">per page</span>
        </div>
        {pages > 1 ? (
          <div className="flex gap-2">
            {page > 1 ? (
              <Link href={href(page - 1, pageSize)} className={buttonClass.secondary}>
                {previous}
              </Link>
            ) : null}
            {page < pages ? (
              <Link href={href(page + 1, pageSize)} className={buttonClass.secondary}>
                {next}
              </Link>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
