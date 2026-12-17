const SAFE_METHODS = new Set(['GET', 'HEAD']);
export function canonicalHost({ baseUrl, legacyHosts = [] }) {
  const canonical = new URL(baseUrl);
  const canonicalHostname = canonical.hostname.toLowerCase();
  const legacy = new Set(legacyHosts.map((host) => host.toLowerCase()).filter((host) => host && host !== canonicalHostname));
  return (req, res, next) => {
    if (!legacy.size) return next();
    const hostname = String(req.hostname || '').toLowerCase().replace(/\.$/, '');
    if (!legacy.has(hostname)) return next();
    const path = String(req.originalUrl || '/');
    const target = new URL(`${canonical.origin}${path.startsWith('/') ? path : `/${path}`}`);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.redirect(SAFE_METHODS.has(req.method) ? 301 : 308, target.href);
  };
}
