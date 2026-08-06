const BOOK_PATH = "/books/";

export function bookPath(bookId: string): string {
  return `${BOOK_PATH}${encodeURIComponent(bookId)}`;
}

export function bookIdFromPath(pathname = window.location.pathname): string | null {
  if (!pathname.startsWith(BOOK_PATH)) return null;
  const encodedId = pathname.slice(BOOK_PATH.length).split("/")[0];
  if (!encodedId) return null;
  try {
    return decodeURIComponent(encodedId);
  } catch {
    return null;
  }
}

/** Navigate without reloading while keeping links copyable and openable in a new tab. */
export function navigate(path: string): void {
  if (window.location.pathname === path) return;
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

