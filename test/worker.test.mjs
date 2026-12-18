import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const origin = "https://worker.example";
const redirect = "https://chatgpt.com/connector/oauth/test-connection";
const resource = origin + "/mcp";
const readScope = "read,profile:read_all,activity:read_all";
let mf, clientId;
let mockOwner = 77;
const athlete = {
  id: 77,
  firstname: "Test runner",
  shoes: [{ id: "g1", distance: 42000 }],
  bikes: [],
};
const activity = {
  id: 99,
  athlete: { id: 77 },
  sport_type: "Run",
  start_date: "2026-12-06T16:00:00Z",
  distance: 5000,
  average_speed: 4,
  gear_id: "g1",
  splits_metric: [{ split: 1, distance: 1000 }],
};

async function upstream(request) {
  const url = new URL(request.url);
  if (url.origin !== "https://www.strava.com")
    throw Error("Unexpected outbound host");
  if (url.pathname === "/oauth/token" && request.method === "POST") {
    const body = new URLSearchParams(await request.text());
    expect(body.get("client_secret")).toBe("fixture-secret");
    return Response.json({
      access_token: "fixture-access",
      refresh_token: "fixture-refresh",
      expires_at: Math.floor(Date.now() / 1000) + 21600,
      athlete: { id: mockOwner },
    });
  }
  expect(request.method).toBe("GET");
  expect(request.headers.get("Authorization")).toBe("Bearer fixture-access");
  const routes = {
    "/api/v3/athlete": athlete,
    "/api/v3/athlete/activities": [activity],
    "/api/v3/activities/99": activity,
    "/api/v3/athlete/clubs": [{ id: 5, name: "Test club" }],
    "/api/v3/athlete/zones": { heart_rate: { zones: [{ min: 0, max: -1 }] } },
    "/api/v3/activities/99/streams": {
      time: { data: [0, 1] },
      heartrate: { data: [140, 142] },
      moving: { data: [true, true] },
      velocity_smooth: { data: [3, 3] },
    },
  };
  if (!Object.hasOwn(routes, url.pathname))
    return new Response(null, { status: 404 });
  return Response.json(routes[url.pathname]);
}
const request = (path, init = {}) =>
  mf.dispatchFetch(new URL(path, origin).href, { redirect: "manual", ...init });
const post = (path, body, headers = {}) =>
  request(path, { method: "POST", headers, body: new URLSearchParams(body) });
const cookies = (res) =>
  res.headers
    .getSetCookie()
    .map((x) => x.split(";")[0])
    .join("; ");
async function signIn(scope = readScope) {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirect,
    resource,
    scope: "strava.read",
    state: "example-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const page = await request("/authorize?" + params);
  expect(page.status).toBe(200);
  const handle = (await page.text()).match(
    /name="handle" value="([^"]+)"/,
  )?.[1];
  expect(handle).toBeTruthy();
  const approved = await post(
    "/authorize",
    { decision: "approve", handle },
    { Cookie: cookies(page), Origin: origin },
  );
  expect(approved.status).toBe(302);
  const auth = new URL(approved.headers.get("Location"));
  expect(auth.origin + auth.pathname).toBe(
    "https://www.strava.com/oauth/authorize",
  );
  expect(auth.searchParams.get("scope")).toBe(readScope);
  expect(auth.searchParams.get("redirect_uri")).toBe(origin + "/callback");
  const callback = new URLSearchParams({
    state: auth.searchParams.get("state"),
    code: "fixture-code",
    scope,
  });
  const res = await request("/callback?" + callback, {
    headers: { Cookie: cookies(approved) },
  });
  return { res, verifier };
}
async function rpc(token, method, params, id = 1) {
  const res = await request("/mcp", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await res.text();
  if (res.status !== 200)
    throw Error("Unexpected MCP status " + res.status + ": " + body);
  const json = body.startsWith("{")
    ? body
    : body
        .split("\n")
        .find((x) => x.startsWith("data:"))
        .slice(5);
  return JSON.parse(json);
}
describe("bundled Worker with intercepted Strava network", () => {
  beforeAll(async () => {
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        scriptPath: "dist/index.js",
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        cf: false,
        kvNamespaces: ["OAUTH_KV"],
        ratelimits: {
          TOOL_RATE_LIMITER: {
            namespace_id: "2531",
            simple: { limit: 30, period: 60 },
          },
        },
        bindings: {
          STRAVA_CLIENT_ID: "fixture-id",
          STRAVA_CLIENT_SECRET: "fixture-secret",
          ALLOWED_STRAVA_ATHLETE_ID: "77",
          CHATGPT_REDIRECT_URI: redirect,
        },
        outboundService: upstream,
      }),
    );
    const res = await request("/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(res.status).toBe(201);
    clientId = (await res.json()).client_id;
  }, 30000);
  afterAll(async () => {
    await mf?.dispose();
  });
  it("advertises matching issuer, resource, registration and S256, and protects MCP", async () => {
    const res = await request("/mcp", { method: "POST" });
    expect(res.status).toBe(401);
    const metadataUrl = res.headers
      .get("WWW-Authenticate")
      .match(/resource_metadata="([^"]+)"/)[1];
    const rm = await (await request(metadataUrl)).json();
    expect(rm.resource).toBe(resource);
    expect(rm.authorization_servers).toHaveLength(1);
    const meta = await (
      await request("/.well-known/oauth-authorization-server")
    ).json();
    expect(meta.issuer).toBe(rm.authorization_servers[0]);
    expect(meta.code_challenge_methods_supported).toContain("S256");
    expect(meta.registration_endpoint).toBe(origin + "/register");
  });
  it("rejects a different Strava athlete at callback", async () => {
    mockOwner = 78;
    try {
      const { res } = await signIn();
      expect(res.status).toBe(403);
    } finally {
      mockOwner = 77;
    }
  });
  it("returns access_denied when Strava read scopes are declined", async () => {
    const { res } = await signIn("read");
    expect(res.status).toBe(302);
    const target = new URL(res.headers.get("Location"));
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.has("code")).toBe(false);
  });
  it("requires the S256 verifier bound to the authorization code", async () => {
    const { res } = await signIn();
    const back = new URL(res.headers.get("Location"));
    const invalid = await post("/token", {
      grant_type: "authorization_code",
      code: back.searchParams.get("code"),
      client_id: clientId,
      redirect_uri: redirect,
      resource,
      code_verifier: "x".repeat(64),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: "invalid_grant" });
  });
  it("completes consent, S256, catalog, every tool, refresh and revocation", async () => {
    const { res, verifier } = await signIn();
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("Location"));
    expect(back.origin + back.pathname).toBe(redirect);
    expect(back.searchParams.get("state")).toBe("example-state");
    const tokenResponse = await post("/token", {
      grant_type: "authorization_code",
      code: back.searchParams.get("code"),
      client_id: clientId,
      redirect_uri: redirect,
      code_verifier: verifier,
      resource,
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json();
    const init = await rpc(tokens.access_token, "initialize", {
      protocolVersion: "2025-11-25",
      clientInfo: { name: "test", version: "1" },
      capabilities: {},
    });
    expect(init.result.serverInfo.name).toBe("personal-strava-mcp");
    const catalog = (await rpc(tokens.access_token, "tools/list", {})).result
      .tools;
    const cases = {
      health: [{}, { connected: true }],
      get_athlete_profile: [{}, { id: 77 }],
      list_activities: [{}, { next_page: null }],
      get_athlete_zones: [{}, { power_watts: null }],
      get_activity_performance: [
        { activity_id: "99" },
        { activity: { id: 99 } },
      ],
      get_activity_streams: [
        { activity_id: "99" },
        { streams: { time: { data: [0, 1] } } },
      ],
      get_club_info: [{}, { clubs: [{ name: "Test club" }] }],
      get_gear: [{}, { shoes: [{ distance_km: 42 }] }],
      analyze_run: [{ activity_id: "99" }, { classified_seconds: 1 }],
      weekly_mileage: [
        { from: "2026-12-07", through: "2026-12-13" },
        { weeks: [{ known_distance_km: 5 }] },
      ],
    };
    expect(catalog.map((t) => t.name).sort()).toEqual(
      Object.keys(cases).sort(),
    );
    for (const [name, [args, expected]] of Object.entries(cases)) {
      const result = (
        await rpc(tokens.access_token, "tools/call", { name, arguments: args })
      ).result;
      expect(result.isError, name + JSON.stringify(result.content)).not.toBe(
        true,
      );
      expect(result.structuredContent.data).toMatchObject(expected);
    }
    const refreshed = await post("/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
      resource,
    });
    expect(refreshed.status).toBe(200);
    const renewed = await refreshed.json();
    const revoked = await post("/token", {
      token: renewed.refresh_token,
      token_type_hint: "refresh_token",
      client_id: clientId,
    });
    expect(revoked.status).toBe(200);
    expect(
      (
        await request("/mcp", {
          method: "POST",
          headers: { Authorization: "Bearer " + renewed.access_token },
        })
      ).status,
    ).toBe(401);
  }, 30000);
});
