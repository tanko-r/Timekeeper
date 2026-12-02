import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCmNumber, splitCmNumber, SIX } from '../server/lib/cmNumber.js';

test('buildCmNumber joins client and matter with a hyphen', () => {
  assert.equal(buildCmNumber('100001', '000012'), '100001-000012');
});

test('splitCmNumber parses a valid CM number', () => {
  assert.deepEqual(splitCmNumber('100001-000012'), { clientNumber: '100001', matterNumber: '000012' });
});

test('splitCmNumber returns null for malformed input', () => {
  assert.equal(splitCmNumber('123-456'), null);
  assert.equal(splitCmNumber('abcdef-000012'), null);
  assert.equal(splitCmNumber('1045330-00012'), null);
  assert.equal(splitCmNumber(''), null);
  assert.equal(splitCmNumber(null), null);
});

test('round-trips', () => {
  const cm = '222222-000001';
  const { clientNumber, matterNumber } = splitCmNumber(cm);
  assert.equal(buildCmNumber(clientNumber, matterNumber), cm);
});

test('SIX matches exactly six digits', () => {
  assert.ok(SIX.test('000000'));
  assert.ok(!SIX.test('00000'));
  assert.ok(!SIX.test('0000000'));
  assert.ok(!SIX.test('12345a'));
});

// Placeholder matter (2026-12-01 feedback): the "Pending" matter uses "$1"
// for both its client number and its matter number.
test('"$1" is a valid placeholder for either part of a CM number', () => {
  assert.ok(SIX.test('$1'));
  assert.ok(!SIX.test('$2'));
  assert.ok(!SIX.test('$12'));
  assert.ok(!SIX.test('$'));
  assert.deepEqual(splitCmNumber('$1-$1'), { clientNumber: '$1', matterNumber: '$1' });
  assert.deepEqual(splitCmNumber('100001-$1'), { clientNumber: '100001', matterNumber: '$1' });
  assert.equal(splitCmNumber('$2-$1'), null);
  assert.equal(buildCmNumber('$1', '$1'), '$1-$1');
});
