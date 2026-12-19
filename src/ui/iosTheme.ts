import { registerPlugin } from '@capacitor/core';
import { isIos } from './platform.ts';

const OniTheme = isIos ? registerPlugin<{ apply(options: { light: boolean }): Promise<void> }>('OniTheme') : null;

/** Match the iPhone status bar and the native surface behind the page. */
export function applyIosTheme(theme: 'oni' | 'akane') {
  OniTheme?.apply({ light: theme === 'akane' }).catch(() => {});
}
