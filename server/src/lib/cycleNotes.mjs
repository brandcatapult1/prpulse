/** Report labels for the notes returned by fn_campaign_counted_cycles (migration 039). */
const CYCLE_NOTE_LABELS = {
  completed_late: 'Completed late',
  previous_cycle_visit: 'Visit from previous cycle',
};

export function cycleNoteLabel(note) {
  return CYCLE_NOTE_LABELS[note] ?? null;
}
