/** Shared pager for dashboard lists. Growing collections never load every row at once. */

export const PAGE_SIZES = [10, 25, 50] as const;
export type PageSize = (typeof PAGE_SIZES)[number];
/** Default rows on a dashboard list. The API still defaults to 50 on paged endpoints. */
export const DEFAULT_PAGE_SIZE: PageSize = 25;

export interface ListPage {
  page: number;
  pageSize: number;
}

export interface Paged<T> extends ListPage {
  total: number;
  rows: T[];
}

export function parseListPage(params: { page?: string; size?: string }): ListPage {
  const page = Math.max(1, Math.floor(Number(params.page)) || 1);
  const size = Number(params.size);
  const pageSize = (PAGE_SIZES as readonly number[]).includes(size)
    ? (size as PageSize)
    : DEFAULT_PAGE_SIZE;
  return { page, pageSize };
}

export function pageOffset(page: number, pageSize: number): number {
  return Math.max(0, (page - 1) * pageSize);
}

export function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, pageSize)));
}

/**
 * Keep other query filters (status, number, dates, …) while changing page or page size.
 * The default size is omitted so URLs stay short.
 */
export function listPageHref(
  pathname: string,
  current: URLSearchParams,
  next: { page: number; size: number },
): string {
  const params = new URLSearchParams(current);
  if (next.page > 1) params.set("page", String(next.page));
  else params.delete("page");
  if (next.size === DEFAULT_PAGE_SIZE) params.delete("size");
  else params.set("size", String(next.size));
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function toPaged<T>(page: ListPage, total: number, rows: T[]): Paged<T> {
  return { page: page.page, pageSize: page.pageSize, total, rows };
}

/** Call-log browse vs search: any filter means the ILIKE / equality search query. */
export function hasCallSearchFilters(query: {
  number?: string;
  from?: unknown;
  to?: unknown;
  direction?: string;
  extension?: string;
  outcome?: string;
}): boolean {
  return Boolean(
    query.number || query.from || query.to || query.direction || query.extension || query.outcome,
  );
}
