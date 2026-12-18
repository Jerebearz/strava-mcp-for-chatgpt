import { z } from "zod";

export const readScopes = [
  "read",
  "profile:read_all",
  "activity:read_all",
] as const;
export const ownerId = z.string().regex(/^[1-9]\d*$/);
export function allowed(
  env: Pick<Env, "ALLOWED_STRAVA_ATHLETE_ID">,
  id: unknown,
) {
  return ownerId.safeParse(id).success && env.ALLOWED_STRAVA_ATHLETE_ID === id;
}
export function hasReadScopes(scopes: string | null) {
  const granted = new Set(scopes?.split(","));
  return (
    granted.size === readScopes.length &&
    readScopes.every((s) => granted.has(s))
  );
}
export function chatGptRedirect(expected: string, candidate: string) {
  try {
    const url = new URL(candidate);
    return (
      candidate === expected &&
      url.origin === "https://chatgpt.com" &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

const credentialsSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: z.number().int().positive(),
  athlete: z.object({ id: z.number().int().positive() }).optional(),
});
export const accessProps = z.object({
  athleteId: ownerId,
  accessToken: z.string().min(1),
});
export const grantProps = accessProps.extend({
  refreshToken: z.string().min(1),
  expiresAt: z.number().int().positive(),
});
export type Grant = z.infer<typeof grantProps>;
type Secrets = Pick<Env, "STRAVA_CLIENT_ID" | "STRAVA_CLIENT_SECRET">;
export class TokenError extends Error {
  constructor(public readonly terminal: boolean) {
    super("Strava token exchange failed.");
  }
}
type GrantRequest = { code: string } | { refresh_token: string };
export async function exchange(
  env: Secrets,
  grant: GrantRequest,
  send: typeof fetch = fetch,
) {
  const params = new URLSearchParams({
    client_id: env.STRAVA_CLIENT_ID,
    client_secret: env.STRAVA_CLIENT_SECRET,
    grant_type: "code" in grant ? "authorization_code" : "refresh_token",
    ...grant,
  });
  const response = await send("https://www.strava.com/oauth/token", {
    method: "POST",
    body: params,
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok)
    throw new TokenError([400, 401, 403].includes(response.status));
  const parsed = credentialsSchema.safeParse(await response.json());
  if (!parsed.success) throw new TokenError(false);
  return parsed.data;
}
export async function rotate(
  env: Secrets,
  props: Grant,
  send = fetch,
  now = Math.floor(Date.now() / 1000),
) {
  let next = props;
  if (props.expiresAt - now < 3600) {
    const tokens = await exchange(
      env,
      { refresh_token: props.refreshToken },
      send,
    );
    if (tokens.athlete && String(tokens.athlete.id) !== props.athleteId)
      throw new TokenError(true);
    next = {
      ...props,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: tokens.expires_at,
    };
  }
  if (next.expiresAt - now < 120) throw new TokenError(false);
  return {
    newProps: next,
    accessTokenProps: accessProps.parse(next),
    accessTokenTTL: Math.min(3600, next.expiresAt - now - 60),
  };
}
