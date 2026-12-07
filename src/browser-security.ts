// The browser UI and OAuth pages are not embeddable. Do not apply this
// document policy to MCP resources or WebSocket upgrades.
export function browserContentPolicy(origin: string, nonce?: string, validatedRedirectUri?: string): string {
  const url = new URL(origin);
  const socketOrigin = `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`;
  // Only a validated registered OAuth callback or a fixed provider origin may extend form-action.
  const redirect = validatedRedirectUri ? new URL(validatedRedirectUri) : null;
  const callbackOrigin = redirect && ["https:", "http:"].includes(redirect.protocol) ? ` ${redirect.origin}` : "";
  return [
    "default-src 'none'",
    `script-src 'self'${nonce ? ` 'nonce-${nonce}'` : ""}`,
    "style-src 'self' 'unsafe-inline'", // existing dashboard dynamic style attributes
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src 'self' ${socketOrigin}`,
    `form-action 'self'${callbackOrigin}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

export function protectBrowserResponse(response: Response, request: Request): Response {
  if (response.status === 101) return response;
  const url = new URL(request.url);
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  if (url.protocol === "https:") headers.set("Strict-Transport-Security", "max-age=31536000");
  if (headers.get("content-type")?.toLowerCase().includes("text/html") && !headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", browserContentPolicy(url.origin));
  }
  return new Response(response.body, {status: response.status, statusText: response.statusText, headers});
}

export function safeDecodeURIComponent(value: string): string | null {
  try { return decodeURIComponent(value); } catch { return null; }
}
