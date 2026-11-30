'use client';

import { ChevronDown } from 'lucide-react';
import { useState } from 'react';

/** How many items of a long list to show: the first `initial`, then `step` more per "Read more". */
export function useReadMore(initial: number, step = initial) {
  const [shown, setShown] = useState(initial);
  return { shown, initial, more: () => setShown((value) => value + step), all: () => setShown(Number.MAX_SAFE_INTEGER), reset: () => setShown(initial) };
}

/** The "Read more" control under a shortened list; renders nothing once everything is shown. */
export function ReadMore({ shown, initial, total, onMore, onLess, noun }: {
  shown: number; initial: number; total: number; onMore: () => void; onLess: () => void; noun: string;
}) {
  const hidden = total - shown;
  if (hidden <= 0 && total <= initial) return null;
  return <div className="read-more">
    {hidden > 0
      ? <button type="button" className="inbox-button" onClick={onMore}><ChevronDown size={14} aria-hidden="true" /> Read more ({hidden} more {noun})</button>
      : <button type="button" className="inbox-button" onClick={onLess}>Show less</button>}
  </div>;
}
