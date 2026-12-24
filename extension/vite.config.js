import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

function postBuildArtifactsPlugin() {
  return {
    name: 'post-build-artifacts',
    closeBundle() {
      const distDir = resolve(__dirname, 'dist');
      mkdirSync(distDir, { recursive: true });
      const workerSrc = resolve(__dirname, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs');
      if (existsSync(workerSrc)) {
        copyFileSync(workerSrc, resolve(distDir, 'pdf.worker.min.mjs'));
      }
      for (const dirName of ['cmaps', 'standard_fonts']) {
        const srcAssetDir = resolve(__dirname, 'node_modules/pdfjs-dist', dirName);
        if (existsSync(srcAssetDir)) {
          cpSync(srcAssetDir, resolve(distDir, dirName), { recursive: true });
        }
      }

      // Generate clean, ready-to-upload static shell for GitHub Pages / Cloudflare Pages
      const pagesDir = resolve(__dirname, '..', 'github-pages-dist');
      rmSync(pagesDir, { recursive: true, force: true });
      mkdirSync(pagesDir, { recursive: true });

      copyFileSync(resolve(distDir, 'viewer.html'), resolve(pagesDir, 'index.html'));
      if (existsSync(resolve(distDir, 'sw.js'))) {
        copyFileSync(resolve(distDir, 'sw.js'), resolve(pagesDir, 'sw.js'));
      }
      if (existsSync(resolve(distDir, 'pdf.worker.min.mjs'))) {
        copyFileSync(resolve(distDir, 'pdf.worker.min.mjs'), resolve(pagesDir, 'pdf.worker.min.mjs'));
      }
      for (const dirName of ['assets', 'cmaps', 'standard_fonts']) {
        const distSubDir = resolve(distDir, dirName);
        if (existsSync(distSubDir)) {
          cpSync(distSubDir, resolve(pagesDir, dirName), { recursive: true });
        }
      }
      // Prevent GitHub Pages Jekyll from ignoring files
      writeFileSync(resolve(pagesDir, '.nojekyll'), '');
    }
  };
}

export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome122',
    rollupOptions: {
      input: {
        viewer: resolve(__dirname, 'viewer.html'),
        popup: resolve(__dirname, 'popup.html'),
        background: resolve(__dirname, 'src/background.js'),
        bridge: resolve(__dirname, 'src/bridge.js'),
        nativeReturn: resolve(__dirname, 'src/native-return.js')
      },
      output: {
        entryFileNames: (chunkInfo) => {
          if (chunkInfo.name === 'background') return 'background.js';
          if (chunkInfo.name === 'bridge') return 'bridge.js';
          if (chunkInfo.name === 'nativeReturn') return 'native-return.js';
          return 'assets/[name].js';
        },
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]'
      }
    }
  },
  plugins: [tailwindcss(), postBuildArtifactsPlugin()]
});
