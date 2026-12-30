import react from '@vitejs/plugin-react';

// The engine (../src) is never bundled: main loads it at runtime by absolute path
// (a computed dynamic import rollup leaves external), so import.meta.url keeps
// resolving its sibling asset folders (agents/, factories/, templates/, docs/).
export default {
  main: {},
  preload: {
    // Sandboxed preload must be CommonJS. The package is type:module, so a .js is ESM;
    // emit .cjs to force CommonJS.
    build: { rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } } },
  },
  renderer: {
    plugins: [react()],
  },
};
