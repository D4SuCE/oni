// Only the background lets the Windows acrylic show through. Keep the original Oni
// preference and give the light theme its own value, initially opaque.

import { create } from 'zustand';
import type { Theme } from './theme.ts';

const keys = { oni: 'ui.seeThrough', akane: 'ui.seeThrough.akane' };
export const MAX_SEE_THROUGH = 0.8;

function initial(theme: Theme) {
  try {
    const raw = localStorage.getItem(keys[theme]);
    if (raw !== null && Number.isFinite(Number(raw))) return Math.min(MAX_SEE_THROUGH, Math.max(0, Number(raw)));
  } catch {
    /* storage unavailable */
  }
  return theme === 'oni' ? 0.3 : 0;
}

const read = () => ({ oni: initial('oni'), akane: initial('akane') });
export const useSeeThrough = create<Record<Theme, number>>(read);

export function connectSeeThrough() {
  const apply = ({ oni, akane }: Record<Theme, number>) => {
    const style = document.documentElement.style;
    style.setProperty('--see-through', String(oni));
    style.setProperty('--akane-see-through', String(akane));
    document.documentElement.classList.toggle('akane-glass', akane > 0);
  };
  apply(useSeeThrough.getState());
  useSeeThrough.subscribe(apply);
  window.addEventListener('storage', (event) => {
    if (event.key === null || Object.values(keys).includes(event.key)) useSeeThrough.setState(read());
  });
}

export function setSeeThrough(theme: Theme, value: number) {
  const v = Math.min(MAX_SEE_THROUGH, Math.max(0, value));
  useSeeThrough.setState({ [theme]: v });
  try {
    localStorage.setItem(keys[theme], String(v));
  } catch {
    /* storage unavailable */
  }
}
