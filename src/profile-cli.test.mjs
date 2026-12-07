import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createAnalyticsRepository } from './analytics.repository.mjs';
import { verifyPassphrase } from './identity.mjs';
import { parseArguments, readPassphrase, runProfileCreate } from './profile-cli.mjs';
import { loadModel } from './server.mjs';
import { createTempDatabase, randomPassphrase } from './testkit.mjs';

function createOutput() {
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', (chunk) => chunks.push(String(chunk)));
  return { stream, text: () => chunks.join('') };
}

function pipedInput(text) {
  const input = new PassThrough();
  input.end(text);
  return input;
}

function ttyInput() {
  const input = new PassThrough();
  input.isTTY = true;
  input.rawModes = [];
  input.setRawMode = (mode) => input.rawModes.push(mode);
  return input;
}

async function run({ argv, input, databasePath }) {
  const output = createOutput();
  const errors = createOutput();
  const code = await runProfileCreate({
    argv,
    input,
    output: output.stream,
    errors: errors.stream,
    databasePath,
    model: loadModel(),
  });
  return { code, output: output.text(), errors: errors.text() };
}

function readProfiles(databasePath, ids) {
  const repository = createAnalyticsRepository({ databasePath, model: loadModel() });
  try {
    return Object.fromEntries(
      ids.map((id) => [
        id,
        { profile: repository.access.getProfile(id), grants: repository.access.getGrantedStoreIds(id) },
      ]),
    );
  } finally {
    repository.close();
  }
}

test('arguments are parsed into a profile definition', () => {
  assert.deepEqual(
    parseArguments([
      '--id',
      'manager-cedar',
      '--name',
      'Cedar manager',
      '--role',
      'manager',
      '--stores',
      'store-cedar,store-river',
    ]),
    {
      id: 'manager-cedar',
      displayName: 'Cedar manager',
      role: 'manager',
      storeIds: ['store-cedar', 'store-river'],
    },
  );
  assert.deepEqual(parseArguments(['--id', 'owner-main', '--name', 'Owner', '--role', 'owner']).storeIds, []);
});

test('unknown flags and missing values are refused', () => {
  assert.throws(() => parseArguments(['--id', 'a', '--bogus', 'x']), /Unknown option/);
  assert.throws(() => parseArguments(['--id', 'manager-cedar', '--role', 'manager']), /--name is required/);
  assert.throws(() => parseArguments(['--name', 'Owner', '--role', 'owner']), /--id is required/);
  assert.throws(() => parseArguments(['--id', 'a', '--name', 'A']), /--role is required/);
});

test('a piped passphrase is read from the first line and trimmed of its line ending', async () => {
  const output = createOutput();

  assert.equal(
    await readPassphrase({ input: pipedInput('first line\r\nsecond line\n'), output: output.stream }),
    'first line',
  );
  assert.equal(await readPassphrase({ input: pipedInput('no newline'), output: output.stream }), 'no newline');
  assert.equal(await readPassphrase({ input: pipedInput(''), output: output.stream }), '');
});

test('a typed passphrase is read without echo, asked twice, and the terminal is restored', async () => {
  const input = ttyInput();
  const output = createOutput();
  const secret = randomPassphrase();
  const pending = readPassphrase({ input, output: output.stream });
  setImmediate(() => input.write(`${secret}x\u007f\r${secret}\r`));

  assert.equal(await pending, secret);
  assert.equal(output.text().includes(secret), false);
  assert.match(output.text(), /Passphrase/);
  assert.match(output.text(), /Repeat the passphrase/);
  assert.deepEqual(input.rawModes, [true, false]);
});

test('typed passphrases that differ are refused', async () => {
  const input = ttyInput();
  const output = createOutput();
  const pending = readPassphrase({ input, output: output.stream });
  setImmediate(() => input.write(`${randomPassphrase()}\r${randomPassphrase()}\r`));

  await assert.rejects(pending, /did not match/);
  assert.deepEqual(input.rawModes, [true, false]);
});

test('Ctrl+C at the prompt cancels without creating anything', async () => {
  const input = ttyInput();
  const pending = readPassphrase({ input, output: createOutput().stream });
  setImmediate(() => input.write('\u0003'));

  await assert.rejects(pending, /cancelled/i);
  assert.deepEqual(input.rawModes, [true, false]);
});

test('creating an owner and a two-store manager stores hashes and grants, and prints no secret', async () => {
  const databasePath = createTempDatabase();
  const ownerSecret = randomPassphrase();
  const managerSecret = randomPassphrase();

  const owner = await run({
    argv: ['--id', 'owner-main', '--name', 'Main owner', '--role', 'owner'],
    input: pipedInput(`${ownerSecret}\n`),
    databasePath,
  });
  const manager = await run({
    argv: [
      '--id',
      'manager-cedar',
      '--name',
      'Cedar manager',
      '--role',
      'manager',
      '--stores',
      'store-cedar,store-river',
    ],
    input: pipedInput(`${managerSecret}\n`),
    databasePath,
  });

  assert.deepEqual([owner.code, manager.code], [0, 0]);
  for (const text of [owner.output, owner.errors, manager.output, manager.errors]) {
    assert.equal(text.includes(ownerSecret) || text.includes(managerSecret), false);
  }
  assert.match(manager.output, /manager-cedar/);
  const stored = readProfiles(databasePath, ['owner-main', 'manager-cedar']);
  assert.equal(stored['owner-main'].profile.role, 'owner');
  assert.equal(await verifyPassphrase(ownerSecret, stored['owner-main'].profile.passphraseHash), true);
  assert.equal(await verifyPassphrase(managerSecret, stored['manager-cedar'].profile.passphraseHash), true);
  assert.equal(await verifyPassphrase(ownerSecret, stored['manager-cedar'].profile.passphraseHash), false);
  assert.deepEqual(stored['manager-cedar'].grants, ['store-cedar', 'store-river']);
  assert.deepEqual(stored['owner-main'].grants, []);
});

test('a duplicate profile, an unknown store, a short passphrase and an empty stdin each fail with exit code 1', async () => {
  const databasePath = createTempDatabase();
  const secret = randomPassphrase();
  const base = ['--id', 'manager-cedar', '--name', 'Cedar manager', '--role', 'manager', '--stores', 'store-cedar'];
  assert.equal((await run({ argv: base, input: pipedInput(`${secret}\n`), databasePath })).code, 0);

  const duplicate = await run({ argv: base, input: pipedInput(`${secret}\n`), databasePath });
  const unknownStore = await run({
    argv: ['--id', 'manager-x', '--name', 'X', '--role', 'manager', '--stores', 'store-nowhere'],
    input: pipedInput(`${secret}\n`),
    databasePath,
  });
  const shortPassphrase = await run({
    argv: ['--id', 'manager-y', '--name', 'Y', '--role', 'manager', '--stores', 'store-cedar'],
    input: pipedInput('short\n'),
    databasePath,
  });
  const noPassphrase = await run({
    argv: ['--id', 'manager-z', '--name', 'Z', '--role', 'manager', '--stores', 'store-cedar'],
    input: pipedInput(''),
    databasePath,
  });
  const badArguments = await run({ argv: ['--id', 'manager-w'], input: pipedInput(`${secret}\n`), databasePath });

  assert.match(duplicate.errors, /already exists/);
  assert.match(unknownStore.errors, /Unknown store: store-nowhere/);
  assert.match(shortPassphrase.errors, /12 to 128 characters/);
  assert.match(noPassphrase.errors, /12 to 128 characters/);
  assert.match(badArguments.errors, /--name is required/);
  for (const failure of [duplicate, unknownStore, shortPassphrase, noPassphrase, badArguments]) {
    assert.equal(failure.code, 1);
    assert.equal(failure.errors.includes(secret), false);
  }
  const ids = ['manager-x', 'manager-y', 'manager-z', 'manager-w'];
  const stored = readProfiles(databasePath, ids);
  for (const id of ids) assert.equal(stored[id].profile, null);
});
