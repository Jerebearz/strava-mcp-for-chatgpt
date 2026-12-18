import { z } from "zod";
import { runningAnalysis } from "./running";

export class ToolError extends Error {}
type Doc = Record<string, unknown>;
const object = z.record(z.string(), z.unknown());
const list = z.array(object);
function record(raw: unknown): Doc {
  const parsed = object.safeParse(raw);
  if (!parsed.success)
    throw new ToolError("Strava returned an incomplete record.");
  return parsed.data;
}
function rows(raw: unknown): Doc[] {
  const parsed = list.safeParse(raw);
  if (!parsed.success)
    throw new ToolError("Strava returned an incomplete collection.");
  return parsed.data;
}
function fields(row: Doc, names: string): Doc {
  return Object.fromEntries(
    names
      .split(" ")
      .map((k) => [
        k,
        ["string", "boolean", "number"].includes(typeof row[k]) ? row[k] : null,
      ]),
  );
}
function subrows(raw: unknown, names: string) {
  return raw == null ? null : rows(raw).map((row) => fields(row, names));
}
function numeric(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}
function km(m: unknown) {
  const value = numeric(m);
  return value === null ? null : value / 1000;
}
export function dayStart(day: string) {
  if (!z.iso.date().safeParse(day).success)
    throw new ToolError("Use a valid YYYY-MM-DD date in Hong Kong.");
  return Date.parse(day + "T00:00:00+08:00") / 1000;
}
export function rangeParams(from?: string, through?: string) {
  if (from && through && from > through)
    throw new ToolError("Start date is after end date.");
  const params = new URLSearchParams();
  if (from) params.set("after", String(dayStart(from) - 1));
  if (through) params.set("before", String(dayStart(through) + 86400));
  return params;
}
const activityFields =
  "id name start_date start_date_local timezone type sport_type workout_type gear_id distance moving_time elapsed_time average_speed max_speed average_heartrate max_heartrate average_cadence total_elevation_gain average_watts max_watts weighted_average_watts device_watts kilojoules suffer_score";
const lapFields =
  "id name lap_index distance moving_time elapsed_time start_date start_index end_index average_speed max_speed average_heartrate max_heartrate average_cadence average_watts total_elevation_gain";
function activity(row: Doc) {
  const speed = numeric(row.average_speed);
  return {
    ...fields(row, activityFields),
    distance_km: km(row.distance),
    calculated_pace_min_per_km:
      speed !== null && speed > 0 ? 1000 / (speed * 60) : null,
    activity_url: "https://www.strava.com/activities/" + row.id,
  };
}
export const channels = [
  "time",
  "distance",
  "altitude",
  "velocity_smooth",
  "heartrate",
  "cadence",
  "watts",
  "temp",
  "moving",
  "grade_smooth",
] as const;
export type Channel = (typeof channels)[number];
type Range = {
  from?: string;
  through?: string;
  sport?: string;
  type?: string;
  page: number;
  per_page: number;
};
export const runs = new Set(["Run", "TrailRun", "VirtualRun"]);
export function hongKongMonday(instant: string) {
  const d = new Date(Date.parse(instant) + 8 * 3600000);
  if (!Number.isFinite(d.getTime()))
    throw new ToolError("Missing activity start time.");
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
export class Strava {
  constructor(
    private readonly athleteId: string,
    private readonly token: string,
    private readonly send: typeof fetch = (input, init) => fetch(input, init),
  ) {}
  private async get(
    path: string,
    params = new URLSearchParams(),
  ): Promise<unknown> {
    const url = new URL("https://www.strava.com/api/v3" + path);
    url.search = params.toString();
    const res = await this.send(url, {
      method: "GET",
      headers: { Authorization: "Bearer " + this.token },
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      if (res.status === 429) {
        const delay = res.headers.get("Retry-After");
        const wait =
          delay && /^\d{1,8}$/.test(delay)
            ? " Retry after " + delay + " seconds."
            : " Retry after the Strava quota resets.";
        throw new ToolError("Strava rate limit reached." + wait);
      }
      if (res.status === 401)
        throw new ToolError("Strava access expired or was revoked. Reconnect.");
      if (res.status === 403 || res.status === 404)
        throw new ToolError(
          "Unavailable for this athlete or permission level.",
        );
      throw new ToolError(
        "Strava could not complete the request (HTTP " + res.status + ").",
      );
    }
    return res.json();
  }
  private owned(row: Doc) {
    if (String(record(row.athlete).id) !== this.athleteId)
      throw new ToolError("Activity unavailable for this athlete.");
    if (!Number.isSafeInteger(row.id) || Number(row.id) < 1)
      throw new ToolError("Invalid activity ID from Strava.");
    return row;
  }
  async profileData() {
    const row = record(await this.get("/athlete"));
    if (String(row.id) !== this.athleteId)
      throw new ToolError("Athlete identity changed. Reconnect.");
    return row;
  }
  async profile() {
    return fields(
      await this.profileData(),
      "id firstname lastname username weight measurement_preference created_at updated_at",
    );
  }
  async activities(filter: Range) {
    const params = rangeParams(filter.from, filter.through);
    params.set("page", String(filter.page));
    params.set("per_page", String(filter.per_page));
    const batch = rows(await this.get("/athlete/activities", params)).map(
      (row) => this.owned(row),
    );
    return {
      activities: batch
        .filter(
          (a) =>
            (!filter.sport || filter.sport === a.sport_type) &&
            (!filter.type || filter.type === a.type),
        )
        .map(activity),
      page: filter.page,
      next_page: batch.length === filter.per_page ? filter.page + 1 : null,
      upstream_count: batch.length,
    };
  }
  private async detail(id: string, efforts = false) {
    if (!/^[1-9]\d*$/.test(id)) throw new ToolError("Invalid activity ID.");
    const row = this.owned(
      record(
        await this.get(
          "/activities/" + id,
          new URLSearchParams({ include_all_efforts: String(efforts) }),
        ),
      ),
    );
    if (String(row.id) !== id)
      throw new ToolError("Strava returned a different activity.");
    return row;
  }
  async performance(id: string, includeSegments: boolean) {
    const row = await this.detail(id, includeSegments);
    const segments = includeSegments
      ? subrows(
          row.segment_efforts,
          "id name distance elapsed_time moving_time start_date start_index end_index pr_rank average_watts average_heartrate",
        )
      : null;
    return {
      activity: {
        ...activity(row),
        ...fields(
          row,
          "description calories average_temp device_name elev_high elev_low",
        ),
      },
      laps: subrows(row.laps, lapFields),
      kilometre_splits: subrows(
        row.splits_metric,
        "split distance elapsed_time moving_time average_speed average_heartrate elevation_difference pace_zone",
      ),
      best_efforts: subrows(
        row.best_efforts,
        "id name distance elapsed_time moving_time start_date start_index end_index pr_rank",
      ),
      segment_efforts: segments,
    };
  }
  async zones() {
    const raw = record(await this.get("/athlete/zones"));
    const group = (v: unknown) =>
      v == null ? null : subrows(record(v).zones, "min max");
    return {
      heart_rate_bpm: group(raw.heart_rate),
      power_watts: group(raw.power),
    };
  }
  async clubs(page: number, perPage: number) {
    const batch = rows(
      await this.get(
        "/athlete/clubs",
        new URLSearchParams({ page: String(page), per_page: String(perPage) }),
      ),
    );
    return {
      clubs: batch.map((c) =>
        fields(c, "id name sport_type private member_count url"),
      ),
      next_page: batch.length === perPage ? page + 1 : null,
    };
  }
  async gear(threshold?: number) {
    const profile = await this.profileData();
    function items(raw: unknown) {
      if (raw == null) return null;
      return rows(raw).map((g) => {
        const distance = km(g.distance);
        return {
          ...fields(g, "id name primary retired distance"),
          distance_km: distance,
          at_or_above_threshold:
            threshold === undefined || distance === null
              ? null
              : distance >= threshold,
        };
      });
    }
    return {
      shoes: items(profile.shoes),
      bikes: items(profile.bikes),
      threshold_km: threshold ?? null,
    };
  }
  async streams(
    id: string,
    keys: Channel[],
    includeGps: boolean,
    offset: number,
    limit: number,
  ) {
    await this.detail(id);
    const requested: string[] = [...new Set(["time", ...keys])];
    if (includeGps) requested.push("latlng");
    const raw = record(
      await this.get(
        "/activities/" + id + "/streams",
        new URLSearchParams({ keys: requested.join(","), key_by_type: "true" }),
      ),
    );
    const series: Doc = {};
    let longest = 0;
    for (const key of requested) {
      if (raw[key] == null) {
        series[key] = null;
        continue;
      }
      const stream = record(raw[key]);
      if (!Array.isArray(stream.data))
        throw new ToolError("Strava returned an incomplete stream.");
      longest = Math.max(longest, stream.data.length);
      series[key] = {
        ...fields(stream, "resolution original_size series_type"),
        sample_count: stream.data.length,
        data: stream.data.slice(offset, offset + limit),
      };
    }
    return {
      activity_id: id,
      offset,
      streams: series,
      next_offset: offset + limit < longest ? offset + limit : null,
    };
  }
  async analyzeRun(id: string) {
    const activity = await this.detail(id);
    if (!runs.has(String(activity.sport_type)))
      throw new ToolError("Choose a running activity for this analysis.");
    const keys = ["time", "heartrate", "velocity_smooth", "moving"];
    const raw = record(
      await this.get(
        "/activities/" + id + "/streams",
        new URLSearchParams({ keys: keys.join(","), key_by_type: "true" }),
      ),
    );
    const samples = keys.map((key) => {
      if (raw[key] == null) return [];
      const data = record(raw[key]).data;
      if (!Array.isArray(data))
        throw new ToolError("Strava returned an incomplete stream.");
      return data;
    });
    if (samples.some((s) => s.length > 0 && s.length !== samples[0].length))
      throw new ToolError(
        "Strava returned unaligned streams. Zone time and drift cannot be calculated.",
      );
    const zones = await this.zones();
    return {
      activity_id: id,
      missing_streams: keys.filter((_, i) => !samples[i].length),
      ...runningAnalysis(
        samples[0],
        samples[1],
        samples[2],
        samples[3],
        zones.heart_rate_bpm?.map((z) => ({ min: z.min, max: z.max })) ?? null,
      ),
    };
  }
  async weekly(from: string, through: string, startPage: number) {
    rangeParams(from, through);
    const first = hongKongMonday(from + "T00:00:00+08:00");
    if (dayStart(through) - dayStart(from) > 366 * 86400)
      throw new ToolError("Use at most one year per mileage query.");
    const weeks = new Map<
      string,
      {
        known_distance_km: number;
        activities: number;
        missing_distance: number;
      }
    >();
    for (let t = dayStart(first); t <= dayStart(through); t += 7 * 86400) {
      weeks.set(hongKongMonday(new Date(t * 1000).toISOString()), {
        known_distance_km: 0,
        activities: 0,
        missing_distance: 0,
      });
    }
    // Cap upstream calls per tool invocation. Subsequent pages are additive chunks.
    let next: number | null = startPage;
    const seen = new Set<unknown>();
    for (let read = 0; next !== null && read < 3; read++) {
      const page = await this.activities({
        from,
        through,
        page: next,
        per_page: 100,
      });
      for (const a of page.activities as Array<
        Doc & { distance_km: number | null }
      >) {
        if (!runs.has(String(a.sport_type)) || seen.has(a.id)) continue;
        seen.add(a.id);
        const week = weeks.get(hongKongMonday(String(a.start_date)));
        if (!week)
          throw new ToolError(
            "Strava returned an activity outside the requested weeks.",
          );
        week.activities++;
        if (a.distance_km === null) week.missing_distance++;
        else week.known_distance_km += a.distance_km;
      }
      next = page.next_page;
    }
    return {
      from,
      through,
      start_page: startPage,
      next_page: next,
      covers_entire_range: startPage === 1 && next === null,
      weeks: [...weeks].map(([week_start, s]) => ({ week_start, ...s })),
      method:
        "Calculated from Strava Run, TrailRun and VirtualRun distance. Monday weeks in Hong Kong. Edge weeks include only the requested dates. Continuation pages return additive subtotals.",
    };
  }
}
