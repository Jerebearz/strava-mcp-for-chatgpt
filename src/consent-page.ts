import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

/** Escape anything that may have come from the (self-registered, untrusted) MCP client. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #f5f5f4; color: #1c1917; margin: 0; padding: 24px 16px; }
  main { max-width: 440px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 24px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  h1 { font-size: 1.25rem; margin: 0 0 12px; }
  p { line-height: 1.5; }
  .warn { background: #fef3c7; padding: 10px 12px; border-radius: 8px; }
  .muted { color: #57534e; font-size: .9rem; }
  .id { display: block; font: 600 1.05rem ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #f5f5f4; border: 1px solid #d6d3d1; border-radius: 8px; padding: 12px; word-break: break-all; user-select: all; -webkit-user-select: all; cursor: text; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; }
  h2 { font-size: 1rem; margin: 20px 0 6px; }
  ul.check { list-style: none; padding: 0; margin: 8px 0; }
  ul.check li { padding: 6px 0; line-height: 1.4; }
  table.form { width: 100%; border-collapse: collapse; font-size: .9rem; }
  table.form td { padding: 5px 4px; vertical-align: top; border-bottom: 1px solid #e7e5e4; }
  table.form td:first-child { white-space: nowrap; color: #57534e; padding-right: 10px; }
  table.form code { word-break: break-all; user-select: all; -webkit-user-select: all; }
  ol { padding-left: 20px; line-height: 1.5; }
  .actions { display: flex; gap: 12px; margin-top: 20px; }
  button { flex: 1; padding: 12px; border-radius: 8px; border: 1px solid #d6d3d1; font-size: 1rem; cursor: pointer; background: #fff; }
  button.primary { background: #1c1917; color: #fff; border-color: #1c1917; }
  @media (prefers-color-scheme: dark) {
    body { background: #1c1917; color: #f5f5f4; }
    main { background: #292524; }
    .muted { color: #a8a29e; }
    .warn { background: #78350f; }
    .id { background: #1c1917; border-color: #57534e; }
    button { background: #292524; color: #f5f5f4; border-color: #57534e; }
    button.primary { background: #f5f5f4; color: #1c1917; }
  }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function renderConsentPage(
  details: ConsentDescription,
  handle: string,
): string {
  const name = escapeHtml(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`
    : "This app registered itself; its name is not verified.";
  return layout(
    `Connect ${details.clientName} to Strava`,
    `<h1>Allow ${name} to read your Strava data?</h1>
<p>${origin} Access will be sent to <strong>${escapeHtml(details.redirectHost)}</strong>.</p>
${
  details.redirectIsLoopback
    ? '<p class="warn"><strong>This sends access to an app on this computer.</strong> Continue only if you just started connecting from it.</p>'
    : ""
}
<p class="muted">Read-only: athlete profile, clubs, gear and activities, including private workouts and recorded sensor streams. You will sign in with Strava next. Only the allowed Strava account can connect.</p>
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <div class="actions">
    <button name="decision" value="deny">Deny</button>
    <button class="primary" name="decision" value="approve">Continue to Strava</button>
  </div>
</form>`,
  );
}

export function htmlHeaders(base?: Headers): Headers {
  const headers = new Headers(base);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Content-Security-Policy", PAGE_CSP);
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  return headers;
}
