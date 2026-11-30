'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

export type Theme = 'light' | 'dark';
const Context = createContext({ theme: 'dark' as Theme, toggleTheme: () => {} });

/** Night is the default; a saved choice (either way) is respected. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>('dark');
  useEffect(() => {
    const saved = localStorage.getItem('siftvane_theme') ?? localStorage.getItem('clam_theme');
    if (saved === 'light' || saved === 'dark') {
      setTheme(saved);
      document.documentElement.dataset.theme = saved;
    }
  }, []);
  function toggleTheme() {
    const next: Theme = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem('siftvane_theme', next);
  }
  return <Context.Provider value={{ theme, toggleTheme }}>{children}</Context.Provider>;
}

export const useTheme = () => useContext(Context);
