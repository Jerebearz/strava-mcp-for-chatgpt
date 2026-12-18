# Strava MCP for ChatGPT

A single-athlete, read-only TypeScript connector for the documented Strava v3 API. It runs as a Cloudflare Worker and uses Streamable HTTP at `/mcp`. Its production code reads from Strava on demand. Synthetic athletes and workouts live exclusively in the test suite.

This is a source release of a working personal connector. Start with the included synthetic data tests. Before deploying against a real Strava account, obtain written authorization for this app's use of the Strava API and disclosure to ChatGPT. [Strava API policy](https://www.strava.com/legal/api_policy) · [Setup guide](https://fitness-connector-guides.orderlyorbit4.chatgpt.site/strava/)

## Test the connector now

1. Clone this repository or download its source archive. Open the folder in a terminal with Node.js 24 and npm.
2. Run the following commands in that folder. Leave the environment variables empty for this test.

```sh
npm ci
npm run type-check
npm test
```

The test command bundles the actual Worker using a deployment dry run. It then starts a local Worker simulator, completes browser consent and OAuth with a fixture account, discovers the tool catalog, calls each tool and revokes the grant. The simulator intercepts Strava requests, including token exchange. All deployment and secret configuration steps below are separate.

**Verified on 10 December 2026:** type check passed, Wrangler bundle passed, 20 automated tests passed. The two suites cover the following.

| Test surface | Verified locally |
| --- | --- |
| ChatGPT-facing protocol | Consistent issuer and resource discovery, dynamic registration, S256 authorization code exchange, rejection of a mismatched verifier, authenticated initialize, tool discovery and all ten tool calls |
| Access and lifecycle | Anonymous request returns 401, different athlete is rejected at callback, incomplete scopes are denied, MCP refresh succeeds, revoking a refresh grant makes its access token return 401 |
| Strava token adapter | Near-expiry upstream token rotation, replacement refresh token, separation of access and refresh credentials, terminal versus temporary token errors |
| Workout data | Hong Kong date and week boundaries, filtered history pagination, partial mileage chunks, running sport types, gear distances, missing values, zeroes, elapsed versus moving time |
| Streams | Activity owner check before stream access, GPS opt-in, pagination, missing channels, irregular sample timing, pauses, configured zone boundaries, known decoupling result |
| Rate limits | Strava 429 and numeric retry delays reach the caller without returning the upstream response body |

## Tools

| Tool | What this connector returns |
| --- | --- |
| `health` | Checks the upstream athlete endpoint and verifies the authorized athlete identity. |
| `get_athlete_profile` | Owner ID, name, weight and available profile fields. |
| `list_activities` | All sport types, inclusive Hong Kong dates, exact sport and legacy type filters, links, gear IDs and page continuation. |
| `get_athlete_zones` | Athlete-configured heart-rate and power zone limits when returned. |
| `get_activity_streams` | Time, distance, speed, HR, cadence, power, temperature, altitude, moving and grade channels when recorded. GPS requires `include_gps: true`. Page through using `next_offset`. |
| `get_activity_performance` | Individual activity, splits, laps, recorded best efforts, optional segment efforts, speed, power, calories, elevation gain, average temperature and Strava's reported `suffer_score` where supplied. Computed pace is labeled. |
| `get_club_info` | Paginated summaries of the athlete's clubs. Club events are outside the verified public API coverage. |
| `get_gear` | Listed shoes and bikes with cumulative distance and an optional user-selected mileage threshold. Link `gear_id` from history to compare workout types. |
| `weekly_mileage` | Monday-based totals for Run, TrailRun and VirtualRun. Gives known kilometres, missing distances, continuation and coverage. |
| `analyze_run` | Time in the athlete's configured HR zones and an estimate of aerobic decoupling across equal halves of valid moving time. Returns method, gaps, pauses and coverage. |

### Reading the results

- Each successful response includes source, UTC retrieval time, reporting time zone and units. Use the original activity ID and timestamp when matching records. Pace is minutes per kilometre. Raw distances and elevation are metres. Gear and summary results also give kilometres.
- Follow `next_page` until null even when a sport filter produces an empty page. For multi-page comparisons use a fixed end date and deduplicate by activity ID. Strava can change history between requests.
- A weekly mileage call reads at most 300 source activities. Supply the returned page number to continue with the same dates, then sum the chunks once. Partial weeks are clipped to the dates requested. Treat a known-distance sum with missing measurements as a lower bound.
- Null means unavailable. Sampling follows the recording supplied by Strava. The Worker never interpolates a per-second recording. Normal responses omit coordinates. Standard Strava activity records can contain embedded map data, which the Worker discards. Only an explicit GPS stream request includes coordinates in the result.
- The public API can omit paid or recording-dependent fields. This release has no verified source for full activity weather, total descent, proprietary fitness/load scores, retired gear history or club events. There is no estimate substituted for Strava Relative Effort. All-time best-effort progression requires retrieving relevant activities and confirming historical coverage. Race results, easy-run comparisons and cross-training trends depend on the underlying activities and tags.
- Apple Health and Oura have separate connections. When asking ChatGPT to combine sources, use Strava for activity history and gear, Apple Health for primary watch sensor records and Oura for recovery. Match timestamps, sport and duration before summing workouts.

## Why this architecture

This connector adapts the OAuth consent and single-owner Worker design from the owner's MIT-licensed Oura example. ChatGPT authenticates to the Worker. The Worker separately obtains a read-only grant for the owner's Strava application. One KV namespace holds client registrations and OAuth grants, including encrypted upstream credentials. Workout payloads are processed in memory. The Worker grants tools access to the upstream access token only, checks owner identity on each MCP request, and limits tool calls per athlete. The production entry point contains no fixture switch. [Oura source at the reviewed revision](https://github.com/Jerebearz/oura-mcp-for-claude/tree/a52f27956a66b2cdc1d32dd1857b7d807c62e4d1) · [Cloudflare OAuth provider](https://github.com/cloudflare/workers-oauth-provider)

## Deploy and connect after Strava authorizes this use

1. **Confirm access.** Obtain Strava's approval for this exact third-party application and use with ChatGPT. Confirm your ChatGPT web account can use your own custom MCP tools. OpenAI's full custom MCP help page lists Business and Enterprise/Edu on web. The presence of a setup form on Plus does not verify that the tools work on your plan. [OpenAI setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
2. **Create a separate Worker.** In the extracted source folder run `npx wrangler login` and select your Cloudflare account in the browser. Use the free plan if the bindings are available within your quotas. Keep the Worker name in `wrangler.jsonc` separate from your Oura Worker. Run `npm run deploy`. Wrangler is configured to provision a separate KV namespace on first deployment. Record the HTTPS address it prints. With settings empty, discovery is available and athlete sign-in is disabled.
3. **Register the approved Strava application.** In Strava's API application settings, select your authorized application. Enter the Worker's hostname as the authorization callback domain, without the scheme or path. The Worker sends the full upstream callback `https://<worker-host>/callback`. Find your athlete ID in your Strava profile URL, after `/athletes/`. [Strava application settings](https://www.strava.com/settings/api) · [Strava OAuth](https://developers.strava.com/docs/authentication/)
4. **Start configuring the custom app in ChatGPT web.** In Settings under Apps, open the custom MCP creation screen. Use the connection settings below. Copy the exact ChatGPT redirect URI shown for this connection. Keep the form open while adding the four secrets.
5. **Add Worker secrets.** In Cloudflare, open **Workers & Pages → personal-strava-mcp → Settings → Variables and Secrets**. Add each value as a Secret and save/deploy the changes. The CLI equivalent is `npx wrangler secret put NAME`, one name at a time. Never commit or paste values into a chat.

| Worker secret | Value |
| --- | --- |
| `STRAVA_CLIENT_ID` | Client ID of the authorized Strava API app |
| `STRAVA_CLIENT_SECRET` | Client secret of that app |
| `ALLOWED_STRAVA_ATHLETE_ID` | Your exact numeric Strava athlete ID |
| `CHATGPT_REDIRECT_URI` | The full callback URL on https://chatgpt.com displayed for this connector |

6. **Finish connecting.** Save the form in ChatGPT, review the Worker consent screen and sign in with the authorized athlete on Strava. The upstream requested scopes are `read,profile:read_all,activity:read_all`, including access to the owner's private activities. The MCP client and the Strava API app have separate credentials.
7. **Check in a new ChatGPT conversation.** Select the connector, ask “Use Personal Strava to check my connection”, then ask for the last three runs with dates, distances and links. Compare them against the corresponding Strava records. Next, compare one completed Monday–Sunday week, a recorded interval session, HR zones and shoe mileage. Verify refresh after actual token expiry, then disconnect and confirm revocation before treating the connection as accepted.

| ChatGPT field | Setting |
| --- | --- |
| Name | Personal Strava |
| Server URL | `https://<worker-host>/mcp`, using the address from step 2 |
| Authentication | OAuth, with automatic discovery and dynamic client registration |
| Client ID and secret | Leave blank when the UI supports dynamic registration |
| MCP scope, if requested | `strava.read` |
| Authorization and token URLs, if displayed | `https://<worker-host>/authorize` and `https://<worker-host>/token` |
| Redirect URI | Use the exact ChatGPT value in the Worker secret. Strava redirects to the separate Worker `/callback`. |

**If discovery fails**, open the Worker's `/.well-known/oauth-authorization-server` and confirm the issuer and endpoints use the deployed origin. A call to `/mcp` without a token should return HTTP 401 with a resource metadata challenge. If ChatGPT demands static client credentials or omits its redirect URI, account-specific setup remains blocked. The Strava client secret belongs only in the Worker.

## Operations and costs

- Estimated hosting is US$0/month for personal traffic within Cloudflare Workers and KV free quotas, subject to the required bindings being available on your account. No hosting or subscription was purchased during this build. The hosted Worker runs on demand with your computer offline. [Cloudflare pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- Maintain one ChatGPT connection to this Strava app. Concurrent independent grants and distributed refresh races have not been load-tested. The Worker refreshes upstream credentials near expiry and sets downstream token lifetimes accordingly. With a long idle interval or changed credentials, reconnect. API limits and upstream availability may reduce coverage.
- To stop access, disconnect the app in ChatGPT and revoke the application in Strava's settings for connected applications. For an immediate Worker-side stop, disable the Worker or remove its allowed-athlete secret. Remove the dedicated KV namespace if retiring the connector after you have verified its identity. ChatGPT's retention settings separately govern data already returned in conversations.
- Keep dependencies current and rerun the tests after changes. Production observability is disabled by default. Avoid enabling request-body or query logging on OAuth routes. The environment template contains names only.

## License

You can use, change and share the source under the [MIT License](LICENSE). Keep the copyright and permission notices. Created by Jeremy Cheung ([@Jerebearz](https://github.com/Jerebearz)).
