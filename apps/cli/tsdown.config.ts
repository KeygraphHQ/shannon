import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'esm',
  target: 'node18',
  outDir: 'dist',
  clean: true,
  deps: { neverBundle: ['@clack/prompts', 'dotenv', 'smol-toml'] },
  inputOptions: {
    onLog(level, log, defaultHandler) {
      if (log.code === 'UNRESOLVED_IMPORT') {
        defaultHandler('error', log);
        return;
      }
      defaultHandler(level, log);
    },
  },
  banner: { js: '#!/usr/bin/env node' },
});
