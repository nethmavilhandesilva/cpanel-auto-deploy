import { defineConfig } from 'vite';

// './' so the page works at https://<user>.github.io/<repo>/ and in any fork
export default defineConfig({ base: './', build: { target: 'es2022', assetsInlineLimit: 0 } });
