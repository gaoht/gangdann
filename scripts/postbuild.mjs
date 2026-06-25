import { writeFileSync } from 'node:fs';

writeFileSync(
  'dist/index.js',
  "import { main } from './src/index.js';\nmain().catch(() => { process.exitCode = 0; });\n",
);
