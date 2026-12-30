// Encaminha chamadas de API do servidor de desenvolvimento e preview para o backend configurado.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API_TARGET = process.env.VITE_API_URL || 'http://127.0.0.1:3001';

const apiProxy = {
  '/api': { target: API_TARGET, changeOrigin: true },
  '/orders': { target: API_TARGET, changeOrigin: true },
  '/returns': { target: API_TARGET, changeOrigin: true },
  '/vouchers': { target: API_TARGET, changeOrigin: true },
  '/jobs': { target: API_TARGET, changeOrigin: true },
};

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  server: {
    proxy: apiProxy,
  },
  preview: {
    proxy: apiProxy,
  },
});
