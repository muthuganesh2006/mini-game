import { defineConfig } from 'vite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const apiTarget = process.env.HOLOVERSE_API_TARGET || 'http://localhost:3001';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(root, 'index.html'),
        admin: resolve(root, 'admin.html')
      }
    }
  },
  server: {
    proxy: {
      '/api': apiTarget
    }
  }
});
