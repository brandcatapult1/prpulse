import assert from 'node:assert/strict';
import { carriedBalance } from '../../server/src/lib/cycleBalance.mjs';

const cycle = (cycle_start, cycle_end, target, completed) => ({ cycle_start, cycle_end, target, completed });
const cycles = [
  cycle('2026-10-10', '2026-11-10', 15, 1), // ended before the rule starts: nothing carried
  cycle('2026-11-10', '2026-12-10', 15, 2),
  cycle('2026-12-10', '2027-01-10', 15, 3),
  cycle('2027-01-10', '2027-02-10', 15, 30),
  cycle('2027-02-10', '2027-03-10', 15, 0),
];

assert.equal(carriedBalance(cycles, '2026-11-10'), 0);
assert.equal(carriedBalance(cycles, '2026-12-10'), 13);
assert.equal(carriedBalance(cycles, '2027-01-10'), 25); // 15 + 13 - 3
assert.equal(carriedBalance(cycles, '2027-02-10'), 10); // 15 + 25 - 30
assert.equal(carriedBalance([cycle('2026-11-10', '2026-12-10', 10, 12)], '2026-12-10'), 0);
console.log('cycle balance: ok');
