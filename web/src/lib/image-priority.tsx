import React, { createContext, useContext } from 'react';

// The first images a page shows (its top rail) are the largest paint: they load
// at once with high priority. Everything else stays lazy. Wrap those first items
// in <PriorityImages>; image components read the hint with useImagePriority().
const Eager = createContext(false);

export function PriorityImages({ when = true, children }: { when?: boolean; children: React.ReactNode }) {
  return <Eager.Provider value={when}>{children}</Eager.Provider>;
}

/** <img> attributes: eager + high priority inside <PriorityImages>, lazy otherwise. */
export function useImagePriority(): { loading: 'eager' | 'lazy'; fetchPriority?: 'high' } {
  return useContext(Eager) ? { loading: 'eager', fetchPriority: 'high' } : { loading: 'lazy' };
}
