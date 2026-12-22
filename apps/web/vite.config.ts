import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `--mode desktop` builds the interface for the Mac and Windows apps (Tauri).
export default defineConfig(({ mode }) => ({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: mode === 'desktop' ? 5174 : 5173,
    strictPort: mode === 'desktop',
    proxy:
      mode === 'desktop'
        ? undefined
        : {
            '/api': 'http://localhost:3000',
            '/files': 'http://localhost:3000',
            '/health': 'http://localhost:3000',
            '/collab': { target: 'ws://localhost:3000', ws: true },
          },
  },
  build: {
    outDir: mode === 'desktop' ? 'dist-desktop' : 'dist',
    sourcemap: true,
  },
}));
