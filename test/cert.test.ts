import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSecureContext } from 'node:tls';
import { linkIdentity } from '../src/relay/cert.ts';

// The signature's length varies, and with it whether the last line of the PEM is full
test('certificates load whatever their length', () => {
  for (let i = 0; i < 200; i++) {
    const { cert, key } = linkIdentity();
    assert.doesNotThrow(() => createSecureContext({ cert, key }));
    assert.doesNotMatch(cert, /\n\n/);
  }
});
