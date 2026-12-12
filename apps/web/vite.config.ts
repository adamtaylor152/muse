import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// base './' so the built app works under any subpath (e.g. https://host/muse/).
// In dev, /api goes to the MUSE server (apps/server), which holds the TMDB key.
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', priority: 30, test: /node_modules[\\/](react|react-dom|scheduler)/ },
            { name: 'vendor-router', priority: 25, test: /node_modules[\\/]@tanstack/ },
            { name: 'music-studio', priority: 20, maxSize: 420_000, test: /src[\\/](music|music-studio|music-extras|music-social|music-mobile-mixes|music-connect|music-offline)\.(tsx|ts)$/ },
            { name: 'settings-ops', priority: 20, maxSize: 420_000, test: /src[\\/](system-panel|ecosystem-panels|autonomy-ops-panels|power-intelligence-panels|movies-tv-power|smart-home-panel)\.tsx$/ },
            { name: 'settings-core', priority: 15, maxSize: 420_000, test: /src[\\/](settings|quality|naming-studio|import|plex-panel|subtitles-panel|setup-wizard)\.tsx$/ },
          ],
        },
      },
    },
  },
  server: { port: 5173, proxy: { '/api': process.env.MUSE_API ?? 'http://127.0.0.1:4000' } },
});
