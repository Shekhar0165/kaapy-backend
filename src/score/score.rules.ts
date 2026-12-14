/** Kaapy score rules (CIBIL-like). Pure functions, no database. */

export const SCORE_START = 75;
export const SCORE_MAX = 100;
export const SCORE_MIN = 0;
/**
 * Statement paid in full by the next 1st: no points of its own. Points for
 * paying back come per good repayment cycle (limit.rules.ts), so the same
 * good behaviour isn't counted twice.
 */
export const ON_TIME_POINTS = 0;
/** Late months in a row: 1st, 2nd, 3rd and later. */
export const LATE_PENALTIES = [10, 15, 20] as const;
/** Kept per late month when an overdue run is paid back (the "late mark"). */
export const LATE_MARK_POINTS = 2;

export const SCORE_BANDS = ['excellent', 'good', 'fair', 'poor'] as const;
export type ScoreBand = (typeof SCORE_BANDS)[number];

/** Score range of each band (inclusive). */
export const BAND_RANGES: Record<ScoreBand, [number, number]> = {
  excellent: [85, 100],
  fair: [50, 69],
  good: [70, 84],
  poor: [0, 49],
};

export function bandOf(score: number): ScoreBand {
  return SCORE_BANDS.find((band) => score >= BAND_RANGES[band][0]) ?? 'poor';
}

export function clampScore(score: number): number {
  return Math.min(SCORE_MAX, Math.max(SCORE_MIN, Math.round(score)));
}

export function latePenalty(lateMonthsInARow: number): number {
  return LATE_PENALTIES[Math.min(Math.max(lateMonthsInARow, 1), LATE_PENALTIES.length) - 1];
}

export type Review =
  | { outcome: 'nothing_due' }
  | { outcome: 'on_time'; delta: number }
  | { outcome: 'partial' | 'late'; delta: number; lateMonths: number; remaining: number };

/** The review of one statement: what they owed on the 1st vs what they paid by the next 1st. */
export function reviewStatement(due: number, paid: number, lateMonthsBefore: number): Review {
  if (due <= 0) return { outcome: 'nothing_due' };
  if (paid >= due) return { delta: ON_TIME_POINTS, outcome: 'on_time' };
  const lateMonths = lateMonthsBefore + 1;
  const full = latePenalty(lateMonths);
  const partial = paid * 2 >= due;
  return {
    delta: -(partial ? Math.round(full / 2) : full),
    lateMonths,
    outcome: partial ? 'partial' : 'late',
    remaining: due - paid,
  };
}

/** Points back when an overdue run is paid: what was lost, less the late mark. */
export function pointsBack(pointsLost: number, lateMonths: number): number {
  return Math.max(0, pointsLost - LATE_MARK_POINTS * lateMonths);
}
