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
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)/ },
            { name: 'vendor-router', test: /node_modules[\\/]@tanstack/ },
            { name: 'settings-bundle', test: /src[\\/](settings|system-panel|ecosystem-panels|quality|naming-studio|import|plex-panel)\.tsx$/ },
          ],
        },
      },
    },
  },
  server: { port: 5173, proxy: { '/api': process.env.MUSE_API ?? 'http://127.0.0.1:4000' } },
});
