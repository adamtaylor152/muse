import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// base './' so the built app works under any subpath (e.g. https://host/muse/).
export default defineConfig({ base: './', plugins: [react()], server: { port: 5173 } });
