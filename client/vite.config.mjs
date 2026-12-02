import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Retain existing deployment/local environment names without exposing secrets.
  const env = loadEnv(mode, process.cwd(), 'REACT_APP_');
  return {
    plugins: [
      react(),
      {
        name: 'offline-asset-manifest',
        generateBundle(_options, bundle) {
          // The service worker consumes CRA's manifest shape. Include split chunks
          // as well so the entire app remains available after going offline.
          const entrypoints = Object.keys(bundle).filter((name) => /\.(js|css)$/.test(name));
          this.emitFile({
            type: 'asset',
            fileName: 'asset-manifest.json',
            source: JSON.stringify({ entrypoints }),
          });
        },
      },
    ],
    define: {
      'process.env.REACT_APP_API_BASE_URL': JSON.stringify(env.REACT_APP_API_BASE_URL || ''),
      'process.env.REACT_APP_GA4_MEASUREMENT_ID': JSON.stringify(env.REACT_APP_GA4_MEASUREMENT_ID || ''),
    },
    server: { port: 3000, strictPort: true },
    build: {
      outDir: 'build',
      assetsDir: 'static',
      target: ['chrome87', 'edge88', 'firefox78', 'safari14'],
    },
  };
});
