import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createAnalyticsRepository } from './analytics.repository.mjs';
import { createProfile } from './profile-admin.mjs';

const OPTIONS = {
  id: { type: 'string' },
  name: { type: 'string' },
  role: { type: 'string' },
  stores: { type: 'string' },
};
const MAXIMUM_PIPED_BYTES = 1024;

export function parseArguments(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false }));
  } catch (error) {
    throw new Error(
      error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? `Unknown option. ${error.message}` : error.message,
      {
        cause: error,
      },
    );
  }
  for (const required of ['id', 'name', 'role']) {
    if (!values[required]) throw new Error(`--${required} is required.`);
  }
  const storeIds = (values.stores ?? '')
    .split(',')
    .map((storeId) => storeId.trim())
    .filter(Boolean);
  return { id: values.id, displayName: values.name, role: values.role, storeIds };
}

function readPipedLine(input) {
  return new Promise((resolvePromise, rejectPromise) => {
    let text = '';
    const finish = (error) => {
      input.off('data', onData);
      input.off('end', finish);
      input.off('error', rejectPromise);
      if (error) rejectPromise(error);
      else resolvePromise(text.split(/\r?\n/)[0]);
    };
    function onData(chunk) {
      text += String(chunk);
      if (text.includes('\n') || text.length > MAXIMUM_PIPED_BYTES) finish();
    }
    input.on('data', onData);
    input.on('end', () => finish());
    input.on('error', rejectPromise);
  });
}

/** Reads both typed entries in one pass, so characters that arrive together are never lost between prompts. */
function readTypedPassphrase({ input, output }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const entries = [];
    let current = '';
    const finish = (error, value) => {
      input.off('data', onData);
      input.setRawMode(false);
      input.pause?.();
      output.write('\n');
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    function acceptEntry() {
      entries.push(current);
      current = '';
      if (entries.length === 1) {
        output.write('\nRepeat the passphrase: ');
        return;
      }
      if (entries[0] === entries[1]) finish(null, entries[0]);
      else finish(new Error('The passphrases did not match.'));
    }
    function onData(chunk) {
      for (const character of String(chunk)) {
        if (character === '\u0003') return finish(new Error('Cancelled.'));
        if (character === '\r' || character === '\n') acceptEntry();
        else if (character === '\u007f' || character === '\b') current = current.slice(0, -1);
        else if (character >= ' ') current += character;
        if (entries.length === 2) return undefined;
      }
      return undefined;
    }
    output.write('Passphrase: ');
    input.setRawMode(true);
    input.on('data', onData);
    input.resume?.();
  });
}

/** From a terminal the passphrase is typed twice and never echoed; from a pipe it is the first line. */
export function readPassphrase({ input, output }) {
  return input.isTTY ? readTypedPassphrase({ input, output }) : readPipedLine(input);
}

function describeStores(profile) {
  return profile.role === 'owner' ? 'every store' : `store access: ${profile.storeIds.join(', ')}`;
}

export async function runProfileCreate({ argv, input, output, errors, databasePath, model }) {
  let repository = null;
  try {
    const definition = parseArguments(argv);
    const passphrase = await readPassphrase({ input, output });
    if (databasePath !== ':memory:') mkdirSync(dirname(resolve(databasePath)), { recursive: true });
    repository = createAnalyticsRepository({ databasePath, model });
    const created = createProfile({
      access: repository.access,
      knownStoreIds: repository.getStoreIds(),
      profile: definition,
      passphrase,
    });
    output.write(`Created ${created.role} profile "${created.id}" (${describeStores(created)}).\n`);
    return 0;
  } catch (error) {
    errors.write(`${error.message}\n`);
    return 1;
  } finally {
    repository?.close();
  }
}
