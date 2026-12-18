// Work on aligned raw samples. Never interpolate long gaps or turn missing values into zero.
type Interval = { seconds: number; hr: number; speed: number };
export function runningAnalysis(
  time: unknown[],
  hr: unknown[],
  speed: unknown[],
  moving: unknown[],
  zones: { min: unknown; max: unknown }[] | null,
) {
  const bands =
    zones?.map((z) => ({ min_bpm: z.min, max_bpm: z.max, seconds: 0 })) ?? null;
  const intervals: Interval[] = [];
  let zoneCoverage = 0;
  let paused = 0;
  let gap = 0;
  let movingSampleSeconds = 0;
  for (let i = 0; i + 1 < time.length; i++) {
    const t = time[i],
      end = time[i + 1],
      bpm = hr[i],
      pace = speed[i];
    if (typeof t !== "number" || typeof end !== "number" || end <= t) continue;
    const seconds = end - t;
    if (seconds > 10) {
      gap += seconds;
      continue;
    }
    if (moving[i] === false) {
      paused += seconds;
      continue;
    }
    if (moving[i] !== true) continue;
    movingSampleSeconds += seconds;
    if (typeof bpm !== "number" || bpm <= 0) continue;
    const band = bands?.find(
      (b) =>
        typeof b.min_bpm === "number" &&
        typeof b.max_bpm === "number" &&
        bpm >= b.min_bpm &&
        (b.max_bpm === -1 || bpm < b.max_bpm),
    );
    if (band) {
      band.seconds += seconds;
      zoneCoverage += seconds;
    }
    if (typeof pace === "number" && pace > 0)
      intervals.push({ seconds, hr: bpm, speed: pace });
  }
  const covered = intervals.reduce((n, s) => n + s.seconds, 0);
  const sums = [
    { speed: 0, hr: 0 },
    { speed: 0, hr: 0 },
  ];
  let position = 0;
  for (const s of intervals) {
    const first = Math.max(0, Math.min(s.seconds, covered / 2 - position));
    for (const [index, duration] of [first, s.seconds - first].entries()) {
      sums[index].speed += s.speed * duration;
      sums[index].hr += s.hr * duration;
    }
    position += s.seconds;
  }
  const efficiency = sums.map((s) => (s.hr > 0 ? s.speed / s.hr : null));
  const [a, b] = efficiency;
  return {
    zone_seconds: zoneCoverage > 0 ? bands : null,
    classified_seconds: zoneCoverage,
    observed_moving_seconds: movingSampleSeconds,
    excluded_pause_seconds: paused,
    excluded_gap_seconds: gap,
    efficiency_coverage_seconds: covered,
    estimated_decoupling_percent:
      a && b && covered >= 1200 ? 100 * (1 - b / a) : null,
    method:
      "Calculated from moving samples. Zones use [min,max) bpm and -1 for an open maximum. Each left sample represents time until the next. Gaps over 10 s are excluded. Decoupling is the percentage drop in mean speed / mean HR from the first half to the second half of usable moving time, with a 20-minute minimum. Interpret on steady, comparable terrain.",
  };
}
