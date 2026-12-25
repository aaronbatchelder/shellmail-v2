// src/lib/domains.ts
const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeDomain(input: string): string | null {
  let s = input.trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  s = s.split(/[/?#]/)[0].split(":")[0];
  s = s.replace(/^www\./, "");
  return HOST_RE.test(s) ? s : null;
}

export function hostMatches(host: string, domain: string): boolean {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

export function domainOf(address: string): string | null {
  const at = address.lastIndexOf("@");
  if (at < 1) return null;
  return normalizeDomain(address.slice(at + 1));
}

// Naive registrable domain: last two labels. Known limit: multi-part TLDs such as co.uk.
export function baseDomain(host: string): string {
  return host.toLowerCase().split(".").slice(-2).join(".");
}
