import db from '../db/index.js';
import audit from '../audit.js';
import { matchAccountBan } from '../bans.js';
import { clientIp } from '../util/net.js';
export async function hasActiveContentSuspension(userId) {
  const { rows } = await db.query(
    `SELECT id FROM content_suspensions
      WHERE user_id = ? AND active_user_key = ? AND status IN ('pending', 'extended')
      LIMIT 1`,
    [userId, userId],
  );
  return rows.length > 0;
}
export async function accountBanForUser(req, user) {
  const ban = await matchAccountBan({ userId: user.id, email: user.email, ip: clientIp(req) });
  if (ban) await audit.record({ type: 'ban.login_blocked', subjectUserId: user.id, target: ban.id });
  return ban;
}
export async function checkLoginEligibility(req, user) {
  if (await accountBanForUser(req, user)) return { allowed: false, reason: 'banned' };
  if (user.signup_status === 'pending') return { allowed: false, reason: 'pending' };
  if (user.signup_status !== 'approved' || user.email_verified_at == null) return { allowed: false, reason: 'not_approved' };
  const restricted = await hasActiveContentSuspension(user.id);
  return { allowed: true, restricted, next: restricted ? '/account/suspended' : '/dashboard' };
}
