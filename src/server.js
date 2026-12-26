import express from 'express';
import ejs from 'ejs';
import cookieParser from 'cookie-parser';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import config from './config.js';
import db from './db/index.js';
import logger from './logger.js';
import { securityHeaders } from './middleware/security-headers.js';
import { botDefense } from './middleware/bot-defense.js';
import { canonicalHost } from './middleware/canonical-host.js';
import { createCrawlerBanlist, scheduleCrawlerRefresh } from './crawler-banlist.js';
import { sessionMiddleware, requireAuth, requireApproved } from './middleware/session.js';
import { policyGate } from './middleware/policy-gate.js';
import { csrfProtection } from './middleware/csrf.js';
import { restrictedSessionGate } from './middleware/restricted-session.js';
import { deletionSessionGate } from './middleware/deletion-session.js';
import { passwordResetGate } from './middleware/password-reset-gate.js';
import { staffPasskeyGate } from './middleware/staff-passkey-gate.js';
import { scheduleMaintenance } from './maintenance.js';
import { scheduleCommunityRefresh } from './email-domains.js';
import { scheduleMailDrain } from './mail.js';
import { pendingMigrations } from './db/migrate.js';
import consentRoutes from './routes/consent.js';
import legalRoutes from './routes/legal.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import accountRoutes from './routes/account.js';
import publicProfileRoutes, { staticProfileRouter } from './routes/public-profile.js';
import profileEditorRoutes from './routes/profile-editor.js';
import moderationRoutes from './routes/moderation.js';
import contentRuleAdminRoutes from './routes/content-rule-admin.js';
import recoveryRoutes from './routes/recovery.js';
import adminManagementRoutes from './routes/admin-management.js';
import { obfuscateEmail, obfuscateEmails } from './email-obfuscation.js';
import { contentFieldLabel } from './content-fields.js';
import { profileLimitFor, USERNAME_HOLD_MS } from './profiles.js';
const root = fileURLToPath(new URL('..', import.meta.url));
const TEA_STEEP_MS = 4 * 60 * 1000 + 18 * 1000;
const PATIENCE = 'Slow down. The pronouns are not going anywhere.';
const UNAVAILABLE_NOTE = 'Back soon. Nanashi is holding a wire.';
export function teaIsSteeped(startedAt, now = Date.now()) {
  const started = Number(startedAt);
  return Number.isFinite(started) && started > 0 && now - started >= TEA_STEEP_MS;
}
function requestCookie(req, name) {
  const prefix = `${name}=`;
  const found = String(req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!found) return '';
  try {
    return decodeURIComponent(found.slice(prefix.length));
  } catch {
    return '';
  }
}
export function createApp({ crawlerBanlist = createCrawlerBanlist({
  extraCidrs: config.BOT_BLOCKED_CIDRS, cachePath: config.BOT_IP_CACHE_PATH,
  warn: (message) => logger.warn(message),
}), botConfig = config, botOptions = {} } = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.engine('ejs', (file, data, callback) => {
    ejs.renderFile(file, data, { async: true }).then((html) => callback(null, html), callback);
  });
  app.set('view engine', 'ejs');
  app.set('views', path.join(root, 'views'));
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(canonicalHost({ baseUrl: config.BASE_URL, legacyHosts: config.LEGACY_HOSTS }));
  app.locals.crawlerBanlist = crawlerBanlist;
  app.use(botDefense({ ...botOptions, config: botConfig, banlist: crawlerBanlist }));
  app.use((req, res, next) => {
    res.append('Link', '</humans.txt>; rel="author"');
    res.setHeader('X-Nanashi', 'was-here');
    res.setHeader('X-Powered-By', 'caffeine-and-spite');
    if (/\bcurl\//i.test(req.get('user-agent') || '')) res.setHeader('X-Curl', 'excellent-choice');
    if (/\b(lynx|w3m|links|elinks)\b/i.test(req.get('user-agent') || '')) res.setHeader('X-Text-Browser', 'respect');
    if (req.get('dnt') === '1') res.setHeader('X-Tracking', 'was-never-here');
    if (req.get('sec-gpc') === '1') res.setHeader('X-Privacy-Preference', 'acknowledged');
    const status = res.status.bind(res);
    res.status = (code) => {
      if (code === 429) res.setHeader('X-Patience', 'required');
      return status(code);
    };
    const render = res.render.bind(res);
    res.render = (view, data, callback) => {
      if (res.statusCode === 429 && view === 'error' && data && typeof data.message === 'string') {
        return render(view, { ...data, message: `${data.message} ${PATIENCE}` }, callback);
      }
      return render(view, data, callback);
    };
    next();
  });
  app.use((req, res, next) => {
    if (req.method !== 'TRACE') return next();
    res.setHeader('Allow', 'GET, HEAD, POST, OPTIONS');
    return res.type('text/plain').status(405).send('We do not trace. Ever.\n');
  });
  app.get('/', (req, res, next) => {
    const accept = String(req.get('accept') || '');
    if (!/\btext\/plain\b/.test(accept) || /\btext\/html\b/.test(accept)) return next();
    return res.type('text/plain').send([
      'NamelessPronouns',
      '',
      'A profile page that stays simple.',
      '',
      'Create a focused public page for your names, pronouns, identity notes,',
      'and trusted links. No feeds, ads, messages, or user tracking.',
      '',
      'Request an account: /signup',
      'Sign in: /login',
      '',
      'Served in plain text because you asked for plain text.',
      '',
    ].join('\n'));
  });
  app.options('/teapot', (req, res) => {
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.setHeader('X-Brew', 'not-standardized');
    res.status(204).end();
  });
  app.head('/teapot', (req, res) => {
    res.setHeader('X-Tea', 'omitted');
    res.setHeader('X-Tea-Made-By', 'NamelessNanashi');
    res.status(418).end();
  });
  app.get('/teapot', (req, res) => {
    res.setHeader('X-Tea-Made-By', 'NamelessNanashi');
    if (Object.hasOwn(req.query, 'coffee')) {
      return res.type('text/plain').status(406).send('Wrong appliance.\n');
    }
    const now = Date.now();
    if (teaIsSteeped(requestCookie(req, 'np_tea_started'), now)) {
      res.clearCookie('np_tea_started', { httpOnly: true, sameSite: 'lax', path: '/' });
      res.setHeader('X-Tea-Steeped', 'precisely');
      return res.type('text/plain').status(418).send('Properly steeped. It/its, thanks.\n');
    }
    res.cookie('np_tea_started', String(now), { httpOnly: true, sameSite: 'lax', maxAge: 60 * 60 * 1000, path: '/' });
    res.type('text/plain').status(418).send("I'm a teapot. It/its, thanks.\n");
  });
  app.get('/coffee', (req, res) => {
    res.setHeader('X-Tea-Made-By', 'NamelessNanashi');
    res.append('Link', '</teapot>; rel="related"');
    res.type('text/plain').status(418).send('Wrong appliance. Other direction.\n');
  });
  app.get('/status', (req, res) => {
    res.type('text/plain').send('Somehow still running.\n');
  });
  app.get('/everything', (req, res) => {
    res.setHeader('X-Everything', 'did-not-fit');
    res.type('text/plain').status(413).send('Everything did not fit.\n');
  });
  for (const route of ['/something', '/anything']) {
    app.get(route, (req, res) => {
      res.append('Link', '</u/something>; rel="alternate"');
      res.append('Link', '</u/nothing>; rel="alternate"');
      res.append('Link', '</u/everything>; rel="alternate"');
      res.setHeader('X-Choices', 'yours');
      res.type('text/plain').status(300).send('Several things are available. Pick one.\n');
    });
  }
  app.get('/it', (req, res) => {
    res.setHeader('X-Teapot-Solidarity', 'yes');
    res.type('text/plain').status(418).send('It/its. Same as the teapot.\n');
  });
  app.get('/.well-known/change-password', (req, res) => {
    res.redirect(302, '/account/security');
  });
  app.get('/.well-known/security.txt', (req, res) => {
    const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    res.type('text/plain').send([
      `Contact: ${config.BASE_URL}/contact`,
      `Expires: ${expires}`,
      'Preferred-Languages: en',
      `Canonical: ${config.BASE_URL}/.well-known/security.txt`,
      '',
      '# Report it properly and it gets fixed properly.',
      '# Nanashi reads these. Eventually.',
      '',
    ].join('\n'));
  });
  app.get('/humans.txt', (req, res) => {
    res.type('text/plain').send('/* HUMANS */\nHuman: NamelessNanashi\nSite: NamelessPronouns\n\nThanks for remembering the humans behind NamelessPronouns.\n');
  });
  app.get('/ads.txt', (req, res) => {
    res.type('text/plain').send('# No advertisements are available. Yet is not implied.\n');
  });
  app.get('/algorithm', (req, res) => {
    res.type('text/plain').status(404).send('No algorithm lives here. You choose what to read.\n');
  });
  app.get('/robots.txt', (req, res) => {
    res.type('text/plain').send('# Please do not crawl. You would not remember this place anyway.\n# Nanashi was here. The crawler saw nothing.\nUser-agent: *\nDisallow: /\n');
  });
  app.get('/.well-known/nameless', (req, res) => {
    res.json({ name: null, pronouns: 'any/all', owner: 'NamelessNanashi' });
  });
  app.get('/pronouns.txt', (req, res) => {
    res.type('text/plain').send('Pronouns: any/all\nOwner: NamelessNanashi\n\nThis file uses it/its.\n');
  });
  app.head('/nothing', (req, res) => {
    res.setHeader('X-Nothing', 'successfully-returned');
    res.setHeader('X-Nothing-By', 'NamelessNanashi');
    res.setHeader('X-Head', 'nothing-to-see');
    res.setHeader('X-Nothing-Speed', 'optimal');
    res.status(204).end();
  });
  app.get('/nothing', (req, res) => {
    res.setHeader('X-Nothing', 'successfully-returned');
    res.setHeader('X-Nothing-By', 'NamelessNanashi');
    if (Object.hasOwn(req.query, 'something')) {
      return res.type('text/plain').status(409).send('That defeats the purpose.\n');
    }
    if (Object.hasOwn(req.query, 'again')) res.setHeader('X-Nothing-Again', 'yes');
    res.status(204).end();
  });
  app.get('/404', (req, res) => {
    const ownerMessage = Object.hasOwn(req.query, 'owner') ? ' If found, return this page to NamelessNanashi.' : '';
    res.status(404).render('error', {
      title: 'Found it', status: 404, message: `Congratulations. You found it.${ownerMessage}`, repeated404: true,
    });
  });
  app.get('/healthz', async (req, res) => {
    try {
      await db.ping();
      res.status(200).json({ status: 'ok' });
    } catch (err) {
      logger.error('healthz db ping failed', { error: err.message });
      res.status(503).json({ status: 'unavailable', note: UNAVAILABLE_NOTE });
    }
  });
  app.get('/readyz', async (req, res) => {
    try {
      await db.ping();
      const pending = await pendingMigrations();
      if (pending.length > 0) return res.status(503).json({ status: 'migrations-pending', pending, note: UNAVAILABLE_NOTE });
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable', note: UNAVAILABLE_NOTE });
    }
  });
  app.use('/static', express.static(path.join(root, 'public'), {
    immutable: true,
    maxAge: '1y',
    setHeaders(res, filePath) {
      if (filePath.includes(`${path.sep}css${path.sep}`) || filePath.includes(`${path.sep}js${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, no-cache');
      } else if (filePath.includes(`${path.sep}password-wordlists${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  }));
  app.get('/static/vendor/altcha/obfuscation.js', (req, res) => res.sendFile(path.join(root, 'node_modules/altcha/dist/plugins/obfuscation.plugin.min.js')));
  app.get('/static/vendor/altcha/business.css', (req, res) => res.sendFile(path.join(root, 'node_modules/altcha/dist/themes/business.min.css')));
  app.get('/static/vendor/altcha/widget.js', (req, res) => res.sendFile(path.join(root, 'node_modules/altcha/dist/main/altcha.min.js')));
  app.use(staticProfileRouter);
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false, limit: '96kb' }));
  app.use(express.json({ limit: '32kb' }));
  app.use((req, res, next) => {
    res.locals.obfuscateEmail = obfuscateEmail;
    res.locals.obfuscateEmails = obfuscateEmails;
    res.locals.contentFieldLabel = contentFieldLabel;
    next();
  });
  app.use(sessionMiddleware());
  app.use(policyGate());
  app.use(restrictedSessionGate());
  app.use(deletionSessionGate());
  app.use(passwordResetGate());
  app.use(staffPasskeyGate());
  app.use(csrfProtection());
  app.use(consentRoutes);
  app.use(legalRoutes);
  app.use(authRoutes);
  app.use(adminRoutes);
  app.use(adminManagementRoutes);
  app.use(contentRuleAdminRoutes);
  app.use(recoveryRoutes);
  app.use(accountRoutes);
  app.use(moderationRoutes);
  app.use(profileEditorRoutes);
  app.use(publicProfileRoutes);
  app.get('/', (req, res) => res.render('home', { title: 'NamelessPronouns' }));
  app.get('/dashboard', requireApproved, async (req, res) => {
    const { rows } = await db.query(
      `SELECT id, username_display AS username, display_name, published, is_primary
         FROM profiles
        WHERE owner_user_id = ?
        ORDER BY is_primary DESC, created_at, id`,
      [req.user.id],
    );
    res.render('dashboard', {
      title: 'Dashboard',
      profiles: rows,
      profileLimit: profileLimitFor(req.user),
      usernameHoldDays: Math.round(USERNAME_HOLD_MS / 86400000),
    });
  });
  app.get('/account/suspended', requireAuth, (req, res) => res.render('account/suspended', {
    title: 'Account restricted',
    purgeAt: req.deletionRequest ? new Date(Number(req.deletionRequest.purge_after)).toISOString() : null,
  }));
  app.use((req, res) => res.status(404).render('error', { title: 'Not found', status: 404, message: 'Page not found.' }));
  app.use((err, req, res, next) => {
    logger.error('unhandled error', { error: err.message });
    res.status(500).render('error', { title: 'Error', status: 500, message: 'Something broke. It was not you.' });
  });
  return app;
}
export async function start() {
  const app = createApp();
  const server = app.listen(config.PORT, () => {
    logger.info('server listening', { port: config.PORT, backend: db.backend, env: config.NODE_ENV });
  });
  const maintenance = scheduleMaintenance();
  const communityRefresh = scheduleCommunityRefresh();
  const mailDrain = scheduleMailDrain();
  const crawlerRefresh = config.BOT_DEFENSE_ENABLED && config.BOT_IP_REFRESH_ENABLED
    ? scheduleCrawlerRefresh(app.locals.crawlerBanlist, { warn: (message) => logger.warn(message) }) : null;
  async function shutdown(signal) {
    logger.info('shutting down', { signal });
    clearInterval(maintenance);
    if (communityRefresh) clearInterval(communityRefresh);
    clearInterval(mailDrain);
    if (crawlerRefresh) clearInterval(crawlerRefresh);
    server.close(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    });
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return server;
}
if (import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    logger.error('failed to start', { error: err.message });
    process.exit(1);
  });
}
