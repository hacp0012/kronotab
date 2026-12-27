import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { resolve } from 'node:path';

const outFile = resolve(process.cwd(), '.tmp-sync-engine.test.mjs');

try {
  await build({
    entryPoints: [resolve(process.cwd(), 'tests/zenbaseSyncEngine.test.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    outfile: outFile,
    external: ['node:*'],
    define: {
      'import.meta.env': JSON.stringify({
        VITE_ZENBASE_ENDPOINT: 'http://127.0.0.1:8000',
        VITE_ZENBASE_API_KEY: 'zb_pub_test',
      }),
    },
  });

  const result = spawnSync(process.execPath, ['--test', outFile], {
    stdio: 'inherit',
  });
  process.exitCode = result.status ?? 1;
} finally {
  try {
    unlinkSync(outFile);
  } catch {
    // ignore cleanup error
  }
}
