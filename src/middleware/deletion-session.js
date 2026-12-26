const EXACT = new Set([
  '/account/deletion', '/account/reauth', '/logout', '/consent', '/terms',
  '/privacy', '/contact', '/recover', '/legal-requests', '/acknowledgements', '/supporters',
  '/altcha/challenge',
]);
const PREFIX = ['/account/deletion', '/account/reauth', '/login', '/static/'];
export function deletionSessionGate() {
  return (req, res, next) => {
    if (!req.deletionRequest || req.session?.restricted) return next();
    if (EXACT.has(req.path) || PREFIX.some((prefix) => req.path.startsWith(prefix))) return next();
    return res.redirect('/account/deletion');
  };
}
