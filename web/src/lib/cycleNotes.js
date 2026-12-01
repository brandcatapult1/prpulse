/** Why a completed collaboration counts where it does (set by the server's cycle rule). */
const CYCLE_NOTE_LABELS = {
  completed_late: 'Completed late',
  previous_cycle_visit: 'Visit from previous cycle',
};

export function cycleNoteLabel(note) {
  return CYCLE_NOTE_LABELS[note] ?? null;
}
