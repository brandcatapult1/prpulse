/**
 * Adding creators to a campaign, and the Add Creators list.
 * Run: npm run db:test:campaign-populate   (use a throwaway database: it writes sample data)
 */
import pg from 'pg';
import dotenv from 'dotenv';
import { addCreatorsToCampaign } from '../../server/src/lib/campaignPopulate.mjs';
import { listPopulationContactsPaginated } from '../../server/src/lib/contactList.mjs';

dotenv.config();
if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL — skipping campaign-populate tests');
  process.exit(0);
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const q = async (sql, params) => (await pool.query(sql, params)).rows;
const stamp = `${Date.now()}`.slice(-7);
let passed = 0;
function equal(actual, expected, message) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  passed += 1;
}
const [user] = await q("INSERT INTO users (email, full_name, role) VALUES ($1,'Pop Admin','admin') RETURNING id", [`pop-${stamp}@example.test`]);
const [brand] = await q('INSERT INTO brands (brand_name) VALUES ($1) RETURNING id', [`Pop ${stamp}`]);
const [campaign] = await q("INSERT INTO campaigns (campaign_name, brand_id, status) VALUES ($1,$2,'active') RETURNING id", [`Pop ${stamp}`, brand.id]);
try {
  const ids = {};
  let i = 0;
  for (const kind of ['active', 'inactive', 'archived', 'blacklisted']) {
    const [c] = await q("INSERT INTO contacts (full_name, mobile_number, source, status) VALUES ($1,$2,'manual_entry',$3) RETURNING id",
      [`Pop ${kind} ${stamp}`, `+9195${stamp}${++i}0`, kind === 'blacklisted' ? 'active' : kind]);
    if (kind === 'blacklisted') {
      await q('INSERT INTO blacklist_records (contact_id, reason, blacklisted_by) VALUES ($1,$2,$3)', [c.id, 'test', user.id]);
    }
    ids[kind] = c.id;
  }
  const list = async () => (await listPopulationContactsPaginated(pool, campaign.id, { q: stamp })).rows.map((r) => r.full_name.split(' ')[1]);
  equal(await list(), ['active'], 'popup lists only active creators');
  equal((await listPopulationContactsPaginated(pool, campaign.id, { q: stamp, status: 'archived', include_archived: 'true' })).rows.length, 1,
    'popup ignores any request for other statuses');

  const add = async (contactIds) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await addCreatorsToCampaign(client, { campaignId: campaign.id, contactIds, managerId: user.id, userId: user.id });
      await client.query('COMMIT');
      return out;
    } finally {
      client.release();
    }
  };
  const first = await add(Object.values(ids));
  equal([first.created.length, first.skipped.length, first.blocked.length], [1, 0, 3], 'saving adds only the active creator');
  equal((await q('SELECT contact_id FROM engagements WHERE campaign_id=$1', [campaign.id])).map((r) => r.contact_id), [ids.active], 'only that one is on the campaign');
  const again = await add([ids.active, ids.archived]);
  equal([again.created.length, again.skipped.length, again.blocked.length], [0, 1, 1], 'already-added and not-allowed are told apart');
  console.log(`PASS campaign-populate (${passed} checks)`);
} catch (err) {
  console.error('FAIL campaign-populate:', err.message);
  process.exitCode = 1;
} finally {
  await q('DELETE FROM campaigns WHERE id=$1', [campaign.id]);
  await q('DELETE FROM contacts WHERE full_name LIKE $1', [`Pop % ${stamp}`]);
  await q('DELETE FROM brands WHERE id=$1', [brand.id]);
  await q('DELETE FROM users WHERE id=$1', [user.id]);
  await pool.end();
}
