export type IncompleteShiftAlertCandidate = {
  alertType: string;
  sessionStatus: string | null;
  endedAt: string | null;
  newShiftStartedAt: string | null;
};

export function isUnclosedShiftFollowedByNewShift(alert: IncompleteShiftAlertCandidate) {
  return alert.alertType === 'unfinished_shift' &&
    alert.sessionStatus === 'needs_review' &&
    alert.endedAt === null &&
    alert.newShiftStartedAt !== null;
}
