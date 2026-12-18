import { expect, it, describe } from "vitest";
import { Strava, dayStart, rangeParams } from "../src/strava";
import {
  allowed,
  chatGptRedirect,
  hasReadScopes,
  rotate,
  TokenError,
} from "../src/oauth";
import { runningAnalysis } from "../src/running";

const fixture = {
  id: 9,
  athlete: { id: 1 },
  sport_type: "Run",
  start_date: "2026-12-06T16:00:00Z",
  distance: 5000,
};
function mock(respond: (url: URL) => unknown) {
  const calls: URL[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(url);
    expect(url.origin).toBe("https://www.strava.com");
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    const result = respond(url);
    return result instanceof Response ? result : Response.json(result);
  };
  return { api: new Strava("1", "fixture", send), calls };
}
describe("training data", () => {
  it("translates both inclusive day boundaries to exclusive API bounds", () => {
    const p = rangeParams("2026-12-07", "2026-12-07");
    expect(Number(p.get("after"))).toBe(
      Date.parse("2026-12-06T15:59:59Z") / 1000,
    );
    expect(Number(p.get("before"))).toBe(
      Date.parse("2026-12-07T16:00:00Z") / 1000,
    );
    expect(() => dayStart("2026-02-30")).toThrow();
    expect(() => rangeParams("2026-12-08", "2026-12-07")).toThrow();
  });
  it("continues across a full page with zero sport matches", async () => {
    const { api, calls } = mock((url) =>
      url.searchParams.get("page") === "1"
        ? [{ ...fixture, sport_type: "Ride" }]
        : [fixture],
    );
    const filter = { sport: "Run", page: 1, per_page: 1 };
    expect(await api.activities(filter)).toMatchObject({
      activities: [],
      next_page: 2,
    });
    expect(await api.activities({ ...filter, page: 2 })).toMatchObject({
      activities: [{ id: 9, distance_km: 5 }],
    });
    expect(calls).toHaveLength(2);
  });
  it("preserves genuine zeroes, nulls, source time and moving versus elapsed time", async () => {
    const { api } = mock(() => ({
      ...fixture,
      distance: 0,
      moving_time: 540,
      elapsed_time: 600,
      average_speed: 0,
      start_latlng: [22, 114],
      map: { polyline: "private" },
      segment_efforts: [{ segment: { start_latlng: [22, 114] } }],
    }));
    const out = await api.performance("9", false);
    expect(out.activity).toMatchObject({
      distance_km: 0,
      average_heartrate: null,
      moving_time: 540,
      elapsed_time: 600,
      calculated_pace_min_per_km: null,
      start_date: fixture.start_date,
    });
    expect(out.laps).toBeNull();
    expect(JSON.stringify(out)).not.toMatch(/latlng|polyline/);
  });
  it("blocks stream access to someone else's activity before any stream call", async () => {
    const { api, calls } = mock(() => ({ ...fixture, athlete: { id: 8 } }));
    await expect(api.streams("9", ["distance"], true, 0, 10)).rejects.toThrow(
      "unavailable for this athlete",
    );
    expect(calls).toHaveLength(1);
  });
  it("omits GPS by default and pages raw samples without filling missing channels", async () => {
    const { api, calls } = mock((url) =>
      url.pathname.endsWith("/streams")
        ? {
            time: { data: [0, 2, 5], resolution: "high", original_size: 3 },
            latlng: {
              data: [
                [1, 1],
                [2, 2],
                [3, 3],
              ],
            },
          }
        : fixture,
    );
    const out = await api.streams("9", ["distance"], false, 0, 2);
    expect(out).toMatchObject({
      next_offset: 2,
      streams: { distance: null, time: { data: [0, 2], original_size: 3 } },
    });
    expect(out.streams).not.toHaveProperty("latlng");
    expect(calls[1].searchParams.get("keys")).toBe("time,distance");
    expect(await api.streams("9", ["distance"], true, 2, 2)).toMatchObject({
      next_offset: null,
      streams: { latlng: { data: [[3, 3]] } },
    });
    expect(calls[3].searchParams.get("keys")).toContain("latlng");
  });
  it("groups run types by the Hong Kong Monday and preserves unknown distances", async () => {
    const { api } = mock(() => [
      fixture,
      {
        ...fixture,
        id: 10,
        distance: 8500,
        sport_type: "TrailRun",
        start_date: "2026-12-06T15:59:59Z",
      },
      { ...fixture, id: 11, sport_type: "VirtualRun", distance: null },
      { ...fixture, id: 12, sport_type: "Ride" },
    ]);
    const out = await api.weekly("2026-11-30", "2026-12-13", 1);
    expect(out.covers_entire_range).toBe(true);
    expect(out.weeks).toEqual([
      {
        week_start: "2026-11-30",
        activities: 1,
        known_distance_km: 8.5,
        missing_distance: 0,
      },
      {
        week_start: "2026-12-07",
        activities: 2,
        known_distance_km: 5,
        missing_distance: 1,
      },
    ]);
  });
  it("labels a truncated history chunk and allows resuming it", async () => {
    const { api } = mock((url) => {
      const page = Number(url.searchParams.get("page"));
      return page <= 3
        ? Array.from({ length: 100 }, (_, i) => ({
            ...fixture,
            id: page * 100 + i,
          }))
        : [fixture];
    });
    expect(await api.weekly("2026-12-07", "2026-12-13", 1)).toMatchObject({
      next_page: 4,
      covers_entire_range: false,
      weeks: [{ activities: 300 }],
    });
    expect(await api.weekly("2026-12-07", "2026-12-13", 4)).toMatchObject({
      next_page: null,
      covers_entire_range: false,
      weeks: [{ activities: 1 }],
    });
  });
  it("applies mileage thresholds in km and distinguishes zero mileage from missing data", async () => {
    const { api } = mock(() => ({
      id: 1,
      shoes: [{ distance: 500000 }, { distance: 0 }, {}],
    }));
    expect(await api.gear(500)).toMatchObject({
      shoes: [
        { distance_km: 500, at_or_above_threshold: true },
        { distance_km: 0, at_or_above_threshold: false },
        { distance_km: null, at_or_above_threshold: null },
      ],
      bikes: null,
    });
  });
  it("reports retry delays without including response bodies", async () => {
    const { api, calls } = mock(
      () =>
        new Response("private upstream message", {
          status: 429,
          headers: { "Retry-After": "90" },
        }),
    );
    await expect(api.zones()).rejects.toThrow(
      /^Strava rate limit reached. Retry after 90 seconds\.$/,
    );
    expect(calls).toHaveLength(1);
  });
  it("calculates time in the actual zone boundaries with gaps, pauses and missing samples", () => {
    const out = runningAnalysis(
      [0, 2, 5, 8, 20, 22, 24],
      [99, 100, 140, 130, null, 160],
      [],
      [true, true, false, true, true, true],
      [
        { min: 0, max: 100 },
        { min: 100, max: -1 },
      ],
    );
    expect(out).toMatchObject({
      zone_seconds: [{ seconds: 2 }, { seconds: 5 }],
      excluded_pause_seconds: 3,
      excluded_gap_seconds: 12,
      classified_seconds: 7,
      observed_moving_seconds: 9,
      estimated_decoupling_percent: null,
    });
  });
  it("computes a known half-to-half drop in speed/HR efficiency and labels missing coverage", () => {
    const time = Array.from({ length: 121 }, (_, i) => 10 * i);
    const out = runningAnalysis(
      time,
      time.map(() => 150),
      time.map((t) => (t < 600 ? 4 : 3.6)),
      time.map(() => true),
      null,
    );
    expect(out.estimated_decoupling_percent).toBeCloseTo(10);
    expect(out.efficiency_coverage_seconds).toBe(1200);
    expect(out.zone_seconds).toBeNull();
    expect(
      runningAnalysis(time, [], [], [], null).estimated_decoupling_percent,
    ).toBeNull();
  });
});
describe("account and tokens", () => {
  const secrets = {
    STRAVA_CLIENT_ID: "fixture",
    STRAVA_CLIENT_SECRET: "fixture",
  };
  const grant = {
    athleteId: "1",
    refreshToken: "old",
    accessToken: "old-access",
    expiresAt: 1200,
  };
  it("enforces an exact numeric owner and read-only Strava scopes", () => {
    expect(allowed({ ALLOWED_STRAVA_ATHLETE_ID: "1" }, "1")).toBe(true);
    expect(allowed({ ALLOWED_STRAVA_ATHLETE_ID: "" }, "")).toBe(false);
    expect(allowed({ ALLOWED_STRAVA_ATHLETE_ID: "1" }, "11")).toBe(false);
    expect(hasReadScopes("activity:read_all,read,profile:read_all")).toBe(true);
    expect(hasReadScopes("read,activity:write,profile:read_all")).toBe(false);
    expect(hasReadScopes("read")).toBe(false);
  });
  it("accepts only the configured ChatGPT callback", () => {
    const cb = "https://chatgpt.com/connector/oauth/alpha";
    expect(chatGptRedirect(cb, cb)).toBe(true);
    expect(chatGptRedirect(cb, cb + "/")).toBe(false);
    expect(chatGptRedirect("https://foo.test", "https://foo.test")).toBe(false);
  });
  it("renews an expiring Strava token pair and excludes the refresh token from tool context", async () => {
    const send: typeof fetch = async (url, init) => {
      expect(String(url)).toBe("https://www.strava.com/oauth/token");
      expect(new URLSearchParams(String(init?.body)).get("refresh_token")).toBe(
        "old",
      );
      return Response.json({
        access_token: "new",
        refresh_token: "rotated",
        expires_at: 7000,
      });
    };
    expect(await rotate(secrets, grant, send, 1000)).toEqual({
      newProps: {
        ...grant,
        accessToken: "new",
        refreshToken: "rotated",
        expiresAt: 7000,
      },
      accessTokenProps: { athleteId: "1", accessToken: "new" },
      accessTokenTTL: 3600,
    });
  });
  it("distinguishes revoked Strava grants from temporary service errors", async () => {
    for (const status of [401, 503]) {
      try {
        await rotate(
          secrets,
          grant,
          async () => new Response(null, { status }),
          1000,
        );
        throw Error("expected rejection");
      } catch (e) {
        expect(e).toBeInstanceOf(TokenError);
        expect((e as TokenError).terminal).toBe(status === 401);
      }
    }
  });
});
