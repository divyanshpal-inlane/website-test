import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react-swc' // Use only SWC version

// GitHub Pages deploys to /<repo-name>/, so set base accordingly
// Only use GitHub Pages base when explicitly building for GitHub Pages (VITE_GITHUB_PAGES='true')
// This env var is only set in GitHub Actions workflow, not in local dev
const base = process.env.VITE_GITHUB_PAGES === 'true' ? '/website-test/' : '/';

// Files in /public are referenced all over the source as root-absolute strings ("/nav/drive.svg", "/LANE_LOGO.svg"), as
// "./LANE_LOGO.svg", and inside url('/Tag5.svg'). That works at "/" but breaks on GitHub Pages, where the site lives under
// "/website-test/". When a sub-path base is used, prefix those literals in the built JavaScript so every image, icon and
// static file loads. Components that add the base themselves (AssetImage, assetUrl) are left alone. No effect at base "/".
const ABSOLUTE = /(assetSrc:\s*)?(["'`])\/(?!\/)([A-Za-z0-9_\-./ %()]+\.(?:png|jpe?g|svg|webp|gif|ico|mp4|webm|woff2?|pdf))\2/g;
const RELATIVE = /(assetSrc:\s*)?(["'`])(?:\.{1,2}\/)+([A-Za-z0-9_\-./]+\.(?:png|jpe?g|svg|webp|gif|ico|mp4|webm|woff2?|pdf))\2/g;
const CSS_URL = /url\((\\?['"]?)\/(?!\/)([A-Za-z0-9_\-./ %()]+\.(?:png|jpe?g|svg|webp|gif|ico|mp4|webm|woff2?|pdf))\1\)/g;
const prefixPublicAssets = (basePath) => ({
  name: 'prefix-public-assets',
  apply: 'build',
  renderChunk(code) {
    if (basePath === '/') return null;
    let changed = false;
    const fix = (m, helper, quote, p) => {
      if (helper || ('/' + p).startsWith(basePath)) return m;
      changed = true;
      return quote + basePath + p + quote;
    };
    let out = code.replace(ABSOLUTE, fix).replace(RELATIVE, fix);
    out = out.replace(CSS_URL, (m, q, p) => {
      if (('/' + p).startsWith(basePath)) return m;
      changed = true;
      return 'url(' + q + basePath + p + q + ')';
    });
    return changed ? { code: out, map: null } : null;
  },
});

export default defineConfig({
  plugins: [react(), prefixPublicAssets(base)],
  base,
  // MUI v5 uses its default Emotion engine. Don't alias it to the v6
  // styled-components adapter; direct styled-components imports still work.
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          vendor: ['react', 'react-dom'],
          mui: ['@mui/material', '@mui/icons-material'],
          three: ['@react-three/fiber', '@react-spring/three'],
          animation: ['framer-motion', 'gsap']
        }
      }
    },
    chunkSizeWarningLimit: 1000,
    sourcemap: false
  },
  optimizeDeps: {
    include: ['react', 'react-dom', '@emotion/react', '@emotion/styled']
  }
})