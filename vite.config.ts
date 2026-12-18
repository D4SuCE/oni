import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'oni-release-check',
      apply: (_config, env) => env.command === 'build' && env.mode !== 'e2e',
      generateBundle(_options, bundle) {
        for (const asset of Object.values(bundle)) {
          if (asset.type !== 'chunk') continue;
          if (/\b__wave\b/.test(asset.code) || asset.moduleIds.some((id) => /\/src\/(testBridge|ios-smoke|ios-screens)\.ts$/.test(id))) {
            this.error('Test interface included in ' + asset.fileName);
          }
        }
      },
    },
  ],
  base: './',
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: { port: 5173, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
});
