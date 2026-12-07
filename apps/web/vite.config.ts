import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// base './' so the built app works under any subpath (e.g. https://host/muse/).
// In dev, /api goes to the MUSE server (apps/server), which holds the TMDB key.
export default defineConfig({
  base: './',
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': process.env.MUSE_API ?? 'http://127.0.0.1:4000' } },
});
