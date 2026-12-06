import { fileURLToPath } from 'node:url';
import { runProfileCreate } from './profile-cli.mjs';
import { loadModel } from './server.mjs';

// Usage: npm run profile:create -- --id <id> --name <display name> --role owner|manager [--stores a,b]
// The passphrase comes from stdin (typed without echo, or piped); it is never a command-line argument.
process.exitCode = await runProfileCreate({
  argv: process.argv.slice(2),
  input: process.stdin,
  output: process.stdout,
  errors: process.stderr,
  databasePath:
    process.env.RETAILPULSE_DB_PATH ?? fileURLToPath(new URL('../data/retailpulse.sqlite', import.meta.url)),
  model: loadModel(),
});
