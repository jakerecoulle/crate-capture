import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// The release version (repo VERSION file), shown in problem reports.
const VERSION = readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim();

export default defineConfig({
  // Built to phone/dist and served by the cloud Worker. Absolute asset paths so /p works too.
  base: '/',
  define: { __APP_VERSION__: JSON.stringify(VERSION) },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: { polyfill: false }, // no inline/polyfill script: strict CSP
    assetsInlineLimit: 0, // no data: URLs
    sourcemap: false,
  },
  server: { port: 47911, strictPort: true },
  test: {
    include: ['test/unit/**/*.test.ts'],
    environment: 'node',
  },
});
