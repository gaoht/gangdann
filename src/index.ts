export async function main(argv = process.argv): Promise<void> {
  if (argv.includes('--version')) console.log('0.1.0');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
