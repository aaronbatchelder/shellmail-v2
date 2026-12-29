// src/web/pages.ts — the few HTML pages a human sees (/go/*). Plain HTML, one inline stylesheet, no script
// except Turnstile's where a page asks for it. Every value put into a page goes through esc().
import { TURNSTILE_ORIGIN, TURNSTILE_SCRIPT } from "../turnstile";

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ENTITIES[ch]!);

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#111;background:#fff}" +
  "h1{font-size:1.4rem}.code{font:600 1.6rem/1.2 ui-monospace,monospace;letter-spacing:.1em}" +
  "label{display:block;margin:.8rem 0 .2rem}input{font:inherit;padding:.4rem;width:100%;box-sizing:border-box}" +
  "button{font:inherit;padding:.5rem 1rem;margin:.8rem .5rem 0 0;cursor:pointer}" +
  ".error{border-left:4px solid #b00020;padding:.2rem .8rem;background:#fdecee}" +
  ".key{font:1rem ui-monospace,monospace;word-break:break-all;padding:.6rem;background:#f3f3f3}" +
  "h2{font-size:1.1rem;margin-top:1.6rem}code{font:.95em ui-monospace,monospace}a{color:#0645ad}" +
  "@media (prefers-color-scheme:dark){body{color:#eee;background:#111}.key{background:#222}.error{background:#3a0d14}a{color:#8ab4f8}}";

// `indexable` drops the noindex tag, for public pages meant to be found (the /go pages never are).
export function renderPage(
  title: string,
  body: string,
  opts: { status?: number; turnstile?: boolean; indexable?: boolean; headers?: Record<string, string> } = {},
): Response {
  const script = opts.turnstile ? `<script src="${TURNSTILE_SCRIPT}" async defer></script>` : "";
  const robots = opts.indexable ? "" : `<meta name="robots" content="noindex">`;
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `${robots}<title>${esc(title)} · ShellMail</title><style>${STYLE}</style>${script}</head>` +
    `<body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    ...(opts.turnstile ? [`script-src ${TURNSTILE_ORIGIN}`, `frame-src ${TURNSTILE_ORIGIN}`, `connect-src ${TURNSTILE_ORIGIN}`] : []),
  ].join("; ");
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      // The pages carry one-time links and, once, an owner key: never cached, never sent on as a Referer.
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      ...opts.headers,
    },
  });
}

export const paragraph = (text: string) => `<p>${esc(text)}</p>`;
export const errorBox = (text: string) => `<p class="error" role="alert">${esc(text)}</p>`;
