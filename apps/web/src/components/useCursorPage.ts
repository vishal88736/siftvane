'use client';

import { useEffect, useRef, useState } from 'react';

export type CursorPage<T> = { items: T[]; next_before_id: string | null };

export function pageQuery(cursor?: string, filters: Record<string, string> = {}) {
  return new URLSearchParams({ limit: '50', ...filters, ...(cursor ? { before_id: cursor } : {}) }).toString();
}

export function useCursorPage<T>(key: string, revision: number, fetchPage: (cursor?: string) => Promise<CursorPage<T>>) {
  const [request, setRequest] = useState({ key, pages: 1 });
  const [result, setResult] = useState<CursorPage<T> & { key: string; revision: number; pages: number }>({
    key, revision, pages: 0, items: [], next_before_id: null,
  });
  const lastResult = useRef(result);
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const limit = request.key === key ? request.pages : 1;

  useEffect(() => {
    let current = true;
    setLoading(true);
    setError('');
    async function read() {
      const previous = lastResult.current;
      const extending = previous.key === key && previous.revision === revision &&
        previous.pages > 0 && previous.pages < limit && Boolean(previous.next_before_id);
      const items: T[] = extending ? [...previous.items] : [];
      let cursor = extending ? previous.next_before_id : null;
      for (let index = extending ? previous.pages : 0; index < limit; index++) {
        const page = await fetchPage(cursor ?? undefined);
        if (!current) return;
        items.push(...page.items);
        cursor = page.next_before_id;
        if (!cursor) break;
      }
      const loaded = { key, revision, pages: limit, items, next_before_id: cursor };
      lastResult.current = loaded;
      setResult(loaded);
    }
    void read().catch((failure) => {
      if (current) setError(failure instanceof Error ? failure.message : 'Could not load this page');
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [key, revision, limit, attempt, fetchPage]);

  return {
    items: result.key === key ? result.items : [],
    more: result.key === key && Boolean(result.next_before_id),
    loading: result.key !== key || loading,
    error,
    loadMore: () => setRequest({ key, pages: limit + 1 }),
    retry: () => retry((count) => count + 1),
  };
}
