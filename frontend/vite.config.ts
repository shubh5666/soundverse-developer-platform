import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const apiOrigin = loadEnv(mode, '.', 'VITE_').VITE_API_BASE_URL ?? 'http://localhost:3000';
  return {
    plugins: [react()],
    server: {
      port: 5173,
      proxy: {
        '/api': apiOrigin,
        '/v1': apiOrigin,
        '/docs': apiOrigin,
        '/openapi.yaml': apiOrigin,
      },
    },
  };
});
