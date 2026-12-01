import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './',
  define: {
    __BUILD_MINUTE_KST__: JSON.stringify(new Date(Date.now() + 9 * 60 * 60 * 1000)
      .toISOString().slice(0, 16).replace(/\D/g, '')),
  },
  server: {
    port: 5178,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
