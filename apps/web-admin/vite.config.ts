import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const api = process.env.API_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg'],
      manifest: {
        name: 'لوحة إدارة الاستراحة', short_name: 'الإدارة', lang: 'ar', dir: 'rtl',
        theme_color: '#0f6e5c', background_color: '#f4f1ea', display: 'standalone', start_url: '/',
        icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }],
      },
      workbox: { navigateFallbackDenylist: [/^\/v1\//], runtimeCaching: [] },
    }),
  ],
  server: { port: 5175, proxy: { '/v1': { target: api, ws: true, changeOrigin: true } } },
  preview: { port: 5175, proxy: { '/v1': { target: api, ws: true, changeOrigin: true } } },
});
