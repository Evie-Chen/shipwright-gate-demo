import test from 'node:test';
import assert from 'node:assert/strict';
import { seatPrice } from './pricing.js';

test('monthly price is base x seats', () => {
  assert.equal(seatPrice(10, { base: 10, interval: 'monthly' }), 100);
});
