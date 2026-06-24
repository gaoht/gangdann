import { createCommand } from './cli/command.js';

export async function main(argv: string[] = process.argv): Promise<void> {
  await createCommand().parseAsync(argv);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
