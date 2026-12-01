import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

// Static Astro output: ideal for Vercel. Web Serial runs entirely in the browser.
export default defineConfig({
  output: 'static',
  vite: {
    plugins: [tailwindcss()],
  },
});
