import {
  AuthorizationError,
  authorizationErrorRedirect,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { htmlHeaders, renderConsentPage } from "./consent-page";
import {
  allowed,
  chatGptRedirect,
  exchange,
  hasReadScopes,
  ownerId,
  readScopes,
  type Grant,
} from "./oauth";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };
export const authHandler = {
  async fetch(request: Request, baseEnv: Env): Promise<Response> {
    const env = baseEnv as AuthEnv;
    const oauth = env.OAUTH_PROVIDER;
    const url = new URL(request.url);
    const plain = (text: string, status: number) =>
      new Response(text, {
        status,
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Type": "text/plain; charset=utf-8",
        },
      });
    if (!["/authorize", "/callback"].includes(url.pathname))
      return plain(
        "Personal Strava MCP at /mcp",
        url.pathname === "/" ? 200 : 404,
      );
    if (
      !env.STRAVA_CLIENT_ID ||
      !env.STRAVA_CLIENT_SECRET ||
      !ownerId.safeParse(env.ALLOWED_STRAVA_ATHLETE_ID).success ||
      !env.CHATGPT_REDIRECT_URI
    )
      return plain("The owner has not configured this connection.", 503);

    try {
      if (url.pathname === "/authorize" && request.method === "GET") {
        const original = await oauth.parseAuthRequest(request);
        if (
          !chatGptRedirect(env.CHATGPT_REDIRECT_URI, original.redirectUri) ||
          original.codeChallengeMethod !== "S256" ||
          !original.codeChallenge
        ) {
          return plain(
            "This connection requires the configured ChatGPT redirect and S256 PKCE.",
            400,
          );
        }
        const details = await oauth.describeConsent(original);
        const consent = await oauth.beginConsent(original);
        return new Response(renderConsentPage(details, consent.handle), {
          headers: htmlHeaders(consent.headers),
        });
      }
      if (url.pathname === "/authorize" && request.method === "POST") {
        const form = await request.formData();
        const handle = String(form.get("handle") ?? "");
        if (form.get("decision") !== "approve") {
          const denied = await oauth.denyConsent(request, handle);
          return new Response(null, { status: 302, headers: denied.headers });
        }
        const approved = await oauth.approveConsent(request, handle);
        const upstream = await oauth.beginUpstream(approved.request, {
          headers: approved.headers,
        });
        const authorize = new URL("https://www.strava.com/oauth/authorize");
        authorize.search = new URLSearchParams({
          client_id: env.STRAVA_CLIENT_ID,
          response_type: "code",
          scope: readScopes.join(","),
          redirect_uri: url.origin + "/callback",
          state: upstream.state,
          approval_prompt: "force",
        }).toString();
        upstream.headers.set("Location", authorize.href);
        upstream.headers.set("Referrer-Policy", "no-referrer");
        upstream.headers.set("Cache-Control", "no-store");
        return new Response(null, { status: 302, headers: upstream.headers });
      }
      if (url.pathname === "/callback" && request.method === "GET") {
        const { request: original, headers } =
          await oauth.finishUpstream(request);
        const redirect = (location: string) => {
          headers.set("Location", location);
          headers.set("Cache-Control", "no-store");
          headers.set("Referrer-Policy", "no-referrer");
          return new Response(null, { status: 302, headers });
        };
        if (!chatGptRedirect(env.CHATGPT_REDIRECT_URI, original.redirectUri))
          return plain("Client redirect changed.", 403);
        const code = url.searchParams.get("code");
        if (
          !code ||
          url.searchParams.has("error") ||
          !hasReadScopes(url.searchParams.get("scope"))
        ) {
          return redirect(
            authorizationErrorRedirect(
              original,
              "access_denied",
              "Read access was declined or incomplete.",
            ),
          );
        }
        const tokens = await exchange(env, { code });
        const athleteId = String(tokens.athlete?.id ?? "");
        if (!allowed(env, athleteId))
          return plain("This athlete is not authorized.", 403);
        const props: Grant = {
          athleteId,
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
          expiresAt: tokens.expires_at,
        };
        const result = await oauth.completeAuthorization({
          request: original,
          userId: athleteId,
          scope: original.scope,
          props,
          metadata: { label: "Strava" },
        });
        return redirect(result.redirectTo);
      }
      return plain("Method not allowed.", 405);
    } catch (err) {
      if (err instanceof AuthorizationError)
        return plain(
          "Invalid or expired authorization request. Reconnect from ChatGPT.",
          400,
        );
      return plain(
        "Sign-in could not complete. Check the app settings and reconnect.",
        502,
      );
    }
  },
};
