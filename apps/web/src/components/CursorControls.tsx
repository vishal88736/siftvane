'use client';

export function CursorControls({ loading, more, error, loadMore, retry }: {
  loading: boolean; more: boolean; error: string; loadMore: () => void; retry: () => void;
}) {
  if (error) return <div className="inbox-actions">
    <p className="inbox-error" role="alert">{error}</p>
    <button type="button" className="inbox-button" onClick={retry}>Retry</button>
  </div>;
  return more ? <button type="button" className="inbox-button" disabled={loading} onClick={loadMore}>Load more</button>
    : loading ? <p role="status">Loading…</p> : null;
}
