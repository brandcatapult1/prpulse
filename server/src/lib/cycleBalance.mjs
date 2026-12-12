/** Shortfalls are carried forward from cycles ending after this day, the same start as the 4-day rule. */
const CARRY_AFTER = '2026-11-30';

/**
 * "Balance from last month": the previous cycle's Remaining to complete, counted in collaborations.
 * Each earlier cycle passes on target + its own balance - completed (never below 0). `completed` already
 * follows the 4-day rule, so finishing late-cycle work in time lowers the balance by itself.
 *
 * cycles: one campaign's rows of { cycle_start, cycle_end (exclusive), target, completed }, oldest first,
 * dates as YYYY-MM-DD.
 */
export function carriedBalance(cycles, cycleStart) {
  let balance = 0;
  for (const c of cycles) {
    if (c.cycle_start >= cycleStart || c.cycle_end <= CARRY_AFTER) continue;
    balance = Math.max(0, (c.target ?? 0) + balance - (c.completed ?? 0));
  }
  return balance;
}
