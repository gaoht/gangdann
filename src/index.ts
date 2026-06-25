import { createCommand } from './cli/command.js';

export async function main(argv: string[] = process.argv): Promise<void> {
  await createCommand().parseAsync(argv);
}

const scriptPath = process.argv[1]?.replace(/\\/g, '/');
if (import.meta.url.endsWith(scriptPath ?? '')) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
