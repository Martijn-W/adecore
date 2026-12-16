import { createContext, useContext } from 'react';

export type ThemeSide = 'light' | 'dark';

export const ThemeScopeContext = createContext<ThemeSide | null>(null);

/* The side of the nearest `ThemeScope`, or null outside any, where the window's own theme holds. */
export function useThemeScope(): ThemeSide | null {
    return useContext(ThemeScopeContext);
}
