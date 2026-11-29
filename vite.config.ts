import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';

/**
 * Offline support: after the build, write `sw.js` listing EVERY file the app
 * needs, so the first visit stores the whole app on the device and it opens
 * with no internet — on a phone, a tablet or a computer. The version is a hash
 * of those files, so each new deploy installs itself and drops the old copy.
 */
function offlineServiceWorker(): Plugin {
  let outDir = 'dist';
  return {
    name: 'offline-service-worker',
    apply: 'build',
    configResolved(c) { outDir = c.build.outDir; },
    closeBundle() {
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name);
          if (statSync(full).isDirectory()) walk(full);
          else files.push(path.relative(outDir, full).split(path.sep).join('/'));
        }
      };
      walk(outDir);
      const precache = files.filter((f) => f !== 'sw.js').map((f) => `/${f}`);
      const hash = createHash('sha256');
      for (const f of precache) hash.update(f).update(readFileSync(path.join(outDir, f)));
      const version = hash.digest('hex').slice(0, 12);
      const template = readFileSync(path.resolve(__dirname, 'src/sw-template.js'), 'utf8');
      writeFileSync(
        path.join(outDir, 'sw.js'),
        template
          .replace('__VERSION__', version)
          .replace('__PRECACHE__', JSON.stringify(precache))
      );
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  // For the Electron desktop build, assets must load via relative paths
  // (file://). Set ELECTRON=1 when building the .exe. Web/Vercel keeps '/'.
  base: process.env.ELECTRON ? './' : '/',
  // The desktop build loads from file:// and needs no service worker.
  plugins: [react(), ...(process.env.ELECTRON ? [] : [offlineServiceWorker()])],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    host: true,
  },
  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          firebase: ['firebase/app', 'firebase/auth', 'firebase/firestore'],
          pdf: ['jspdf', 'jspdf-autotable'],
          excel: ['xlsx'],
          vendor: ['react', 'react-dom', 'react-router-dom', 'zustand'],
        },
      },
    },
  },
});
