import { externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';

// The engine (../src) is never bundled: main loads it at runtime by absolute path.
// externalizeDepsPlugin keeps package.json deps (node-pty, a native module) external
// so the real .node binary loads at runtime instead of being inlined by rollup.
export default {
  main: { plugins: [externalizeDepsPlugin()] },
  preload: {
    plugins: [externalizeDepsPlugin()],
    // Sandboxed preload must be CommonJS; emit .cjs (the package is type:module).
    build: { rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } },
  },
  renderer: { plugins: [react()] },
};
