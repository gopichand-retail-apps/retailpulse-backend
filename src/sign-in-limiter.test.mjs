import assert from 'node:assert/strict';
import test from 'node:test';
import { createSignInLimiter } from './sign-in-limiter.mjs';

const MINUTE = 60_000;

function attempt(limiter, name, count, nowMs) {
  for (let index = 0; index < count; index += 1) assert.equal(limiter.admit(name, nowMs).admitted, true);
}

test('a profile admits five attempts per window, blocks the sixth and is released when the window ends', () => {
  const limiter = createSignInLimiter();
  attempt(limiter, 'manager-harbor', 5, 1000);

  const blocked = limiter.admit('manager-harbor', 1000 + 10_000);
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.retryAfterSeconds, 50);
  assert.equal(limiter.admit('manager-harbor', 1000 + MINUTE).admitted, true);
});

test('blocked attempts do not extend the window', () => {
  const limiter = createSignInLimiter();
  attempt(limiter, 'manager-harbor', 5, 0);
  for (let index = 0; index < 10; index += 1) limiter.admit('manager-harbor', 30_000);

  assert.equal(limiter.admit('manager-harbor', MINUTE).admitted, true);
});

test('blocking one profile does not block another', () => {
  const limiter = createSignInLimiter();
  attempt(limiter, 'manager-harbor', 5, 0);

  assert.equal(limiter.admit('manager-harbor', 1).admitted, false);
  assert.equal(limiter.admit('owner-demo', 1).admitted, true);
});

test('a successful sign-in releases that profile only', () => {
  const limiter = createSignInLimiter();
  attempt(limiter, 'owner-demo', 4, 0);
  attempt(limiter, 'manager-harbor', 4, 0);
  limiter.release('owner-demo');
  attempt(limiter, 'owner-demo', 2, 1);

  assert.equal(limiter.admit('owner-demo', 2).admitted, true);
  assert.equal(limiter.admit('manager-harbor', 2).admitted, true);
  assert.equal(limiter.admit('manager-harbor', 2).admitted, false);
});

test('attempts across many names reach an overall cap so rotating names cannot evade the limit', () => {
  const limiter = createSignInLimiter({ overallLimit: 8 });
  for (let index = 0; index < 8; index += 1) attempt(limiter, `unknown-${index}`, 1, 0);

  const verdict = limiter.admit('manager-harbor', 1);

  assert.equal(verdict.admitted, false);
  assert.equal(verdict.retryAfterSeconds, 60);
});

test('a success refunds its own attempt from the overall count but never earlier failures', () => {
  const limiter = createSignInLimiter({ overallLimit: 3 });
  attempt(limiter, 'unknown-1', 1, 0);
  attempt(limiter, 'unknown-2', 1, 0);
  attempt(limiter, 'owner-demo', 1, 0);
  assert.equal(limiter.admit('another', 1).admitted, false);

  limiter.release('owner-demo');

  assert.equal(limiter.admit('another', 2).admitted, true);
  assert.equal(limiter.admit('yet-another', 2).admitted, false);
});

test('tracked names are bounded and expired windows are pruned', () => {
  const limiter = createSignInLimiter({ maximumNames: 3, overallLimit: 1000 });
  for (const name of ['a', 'b', 'c', 'd']) attempt(limiter, name, 1, 0);

  assert.equal(limiter.size(), 3);
  assert.equal(limiter.admit('x', MINUTE + 1).admitted, true);
  assert.equal(limiter.size(), 1);
});
