import { defineConfig } from 'tsup';

// eval-core is bundled in, so the published SDK has zero runtime dependencies
export default defineConfig({ entry: ['src/index.ts'], format: ['esm'], dts: true, clean: true, noExternal: ['@switchboard/eval-core'] });
