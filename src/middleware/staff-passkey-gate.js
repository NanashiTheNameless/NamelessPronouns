import config from '../config.js';
const ALLOWED_EXACT = new Set([
  '/account/password-reset-required', '/logout', '/consent', '/terms', '/privacy',
  '/contact', '/legal-requests', '/acknowledgements', '/supporters', '/altcha/challenge',
]);
const ALLOWED_PREFIX = [
  '/static/', '/login', '/forgot-password', '/account/password-reset-required', '/account/reauth', '/account/security',
];
export function staffPasskeyRequired(user) {
  return Boolean(config.REQUIRE_PASSKEY_FOR_STAFF && user && user.staff_role && user.staff_role !== 'none' && Number(user.passkey_count) === 0);
}
export function staffPasskeyGate() {
  return (req, res, next) => {
    if (!staffPasskeyRequired(req.user)) return next();
    if (req.session?.restricted || req.deletionRequest) return next();
    if (ALLOWED_EXACT.has(req.path) || ALLOWED_PREFIX.some((prefix) => req.path.startsWith(prefix))) return next();
    return res.redirect('/account/security?passkey_required=1');
  };
}
