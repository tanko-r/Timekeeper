import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatTimEntries } from '../server/lib/tim.js';

function entry(overrides = {}) {
  return {
    date: '2026-07-06',
    total: 1.5,
    billable: true,
    narrative: 'Review lease (1.2); draft email to landlord (0.3).',
    cm: { cm_number: '100001-000012' },
    ...overrides,
  };
}

test('matches the working .TIM format, including zero padding and final CRLF', () => {
  assert.equal(formatTimEntries([entry()]),
    'am=5400|billed=N|billing=Y|cl=100001|ex=N|f=TIME|ma=100001-000012|' +
    'na=Review lease (1.2); draft email to landlord (0.3).|ss=888888005400|wd=07/06/2026\r\n');
});

test('formats nonbillable records and keeps narratives on one line', () => {
  const out = formatTimEntries([entry(), entry({ total: 0.2, billable: false, narrative: 'A|B\r\nFollow-up' })]);
  const lines = out.split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '');
  assert.match(lines[1], /^am=720\|billed=N\|billing=N\|/);
  assert.ok(lines[1].includes('|na=A/B Follow-up|ss=888888000720|'));
});

test('includes the full placeholder number in the matter field', () => {
  const out = formatTimEntries([entry({ cm: { cm_number: '$1-$1' } })]);
  assert.ok(out.includes('|cl=$1|'));
  assert.ok(out.includes('|ma=$1-$1|'));
});

test('includes the assigned billing task in the TimeSaver u2 field', () => {
  const out = formatTimEntries([entry({ billing_task_code: 'RE109' }), entry()]);
  const [assigned, unassigned] = out.split('\r\n');
  assert.match(assigned, /\|u2=RE109\|wd=/);
  assert.equal(unassigned.includes('|u2='), false);
});
