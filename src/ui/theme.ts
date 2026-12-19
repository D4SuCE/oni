import { create } from 'zustand';
import { applyIosTheme } from './iosTheme.ts';

export type Theme = 'oni' | 'akane';
const KEY = 'ui.theme';

function readTheme(): Theme {
  try {
    if (localStorage.getItem(KEY) === 'akane') return 'akane';
  } catch {
    // A window without access to storage can still switch themes for this session.
  }
  return 'oni';
}

export const useTheme = create<Theme>(() => readTheme());

function apply(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  window.wave?.setLightTheme?.(theme === 'akane');
  applyIosTheme(theme);
}

/** Before loading the library or mounting either window. The mini player shares the same origin. */
export function connectTheme() {
  apply(useTheme.getState());
  useTheme.subscribe(apply);
  window.addEventListener('storage', (event) => {
    if (event.key === KEY || event.key === null) useTheme.setState(readTheme());
  });
}

export function setTheme(theme: Theme) {
  useTheme.setState(theme);
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Keep the in-memory choice.
  }
}
