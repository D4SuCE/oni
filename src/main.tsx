// Entry point for both windows: the main app, or (#mini) the small always-on-top player,
// which is only a remote and must not load the player itself.

import './fonts.css';
import './themes.css';

import { loadStorage } from './api/storage.ts';
import { isIos } from './ui/platform.ts';
import { connectTheme } from './ui/theme.ts';
import { connectSeeThrough } from './ui/seeThrough.ts';

// Electron windows use Windows acrylic, so the page itself must stay see-through.
if (window.wave?.platform === 'electron') {
  document.documentElement.classList.add('acrylic');
  connectSeeThrough();
}
if (isIos) document.documentElement.classList.add('ios');
connectTheme();
// Asked by the iPhone's shell when Oni comes back from the background (OniViewController.checkPage):
// a page that shows nothing (or does not answer) is loaded anew instead of staying black.
(window as { __oniAlive?: () => boolean }).__oniAlive = () => (document.getElementById('root')?.childElementCount ?? 0) > 0;

// The data first (api/storage.ts): the app's parts read it as they load.
if (location.hash === '#mini') import('./mini/MiniPlayer.tsx').then((m) => m.mountMini());
else
  void loadStorage().then(async () => {
    if (import.meta.env.MODE === 'e2e') await import('./testBridge.ts');
    await import('./boot.tsx');
    if (import.meta.env.MODE !== 'e2e') return;
    // iOS simulator runs in CI (Debug builds only set the flag): walk the main path once.
    // The screens for the releases page instead (screens.yml).
    if ((window as { __oniScreens?: boolean }).__oniScreens) import('./ios-screens.ts').then((m) => m.runScreens());
    else if ((window as { __oniTest?: boolean }).__oniTest) import('./ios-smoke.ts').then((m) => m.runSmoke());
  });
