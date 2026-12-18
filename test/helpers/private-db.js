const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
export async function createPrivateDatabase(sourceUrl, tag) {
  const source = new URL(sourceUrl);
  const sourceName = decodeURIComponent(source.pathname.slice(1));
  if (!LOOPBACK.has(source.hostname) || !/^np_[a-z0-9_]+$/.test(sourceName)) {
    throw new Error('Refusing to create a test database outside a local np_ test database');
  }
  const name = `${sourceName}_${tag}${process.pid}_${Math.floor(Math.random() * 1e6)}`.slice(0, 63);
  const { default: pg } = await import('pg');
  const admin = new pg.Client({ connectionString: sourceUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const target = new URL(sourceUrl);
  target.pathname = `/${name}`;
  const drop = async () => {
    const client = new pg.Client({ connectionString: sourceUrl });
    await client.connect();
    try {
      await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await client.end();
    }
  };
  return { url: target.href, drop };
}
