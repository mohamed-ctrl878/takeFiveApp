import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { devCerts } from '../../infra/dev-https';
import { devClearSw } from '../../infra/dev-clear-sw';
import { pushSw } from '../../infra/push-sw';

const api = process.env.API_URL ?? 'http://localhost:4000';
const certs = devCerts();

export default defineConfig({
  plugins: [
    react(),
    devClearSw(),
    pushSw(),
    ...(certs ? [] : [basicSsl()]),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icon.svg', 'logo.webp', 'apple-touch-icon.png'],
      manifest: {
        name: 'Take 5 · لوحة الإدارة', short_name: 'Take 5 إدارة', lang: 'ar', dir: 'rtl',
        theme_color: '#1f2a8c', background_color: '#f4f5fa', display: 'standalone', start_url: '/',
        icons: [
          { src: 'pwa-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'pwa-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
          { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
        ],
      },
      workbox: { importScripts: ['push-sw.js'], globPatterns: ['**/*.{js,css,html,svg,webp,woff2,png}'], navigateFallbackDenylist: [/^\/v1\//], runtimeCaching: [] },
    }),
  ],
  server: { port: 5175, https: certs, proxy: { '/v1': { target: api, ws: true, changeOrigin: true } } },
  preview: { port: 5175, https: certs, proxy: { '/v1': { target: api, ws: true, changeOrigin: true } } },
});
