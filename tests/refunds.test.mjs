import test from 'node:test';
import assert from 'node:assert/strict';

process.env.APP_KEY = 'a'.repeat(40);
delete process.env.INGEST_KEY;
delete process.env.TOTP_SECRET;

const { setDbForTests } = await import('../api/_lib.js');
const tx = (await import('../api/transactions.js')).default;

const log = [];
let found = true;
setDbForTests(async (strs, ...v) => {
  const q = strs.join('?').replace(/\s+/g, ' ').trim();
  log.push([q, v]);
  if (q.startsWith('SELECT fails FROM auth_fails')) return [];
  if (q.startsWith('UPDATE transactions SET refunded_at')) return found ? [{ id: 1 }] : [];
  return [];
});
const call = async (query, body) => {
  const res = { code: 0, body: null, setHeader() {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await tx({ method: 'PUT', query, headers: { 'x-app-key': 'a'.repeat(40), 'x-real-ip': '9.9.9.9' }, body }, res);
  return res;
};

test('rimborsata: salva la data solo per le spese da farsi rimborsare', async () => {
  log.length = 0; found = true;
  assert.equal((await call({ id: '5' }, { refunded: true })).code, 200);
  const q = log.find(([x]) => x.startsWith('UPDATE transactions SET refunded_at'));
  assert.ok(q[0].includes('refund AND type = \'expense\''));
  assert.ok(typeof q[1][0] === 'string' && !Number.isNaN(Date.parse(q[1][0])));
});

test('annulla: rimette la spesa tra quelle da incassare (data vuota)', async () => {
  log.length = 0; found = true;
  assert.equal((await call({ id: '5' }, { refunded: false })).code, 200);
  const q = log.find(([x]) => x.startsWith('UPDATE transactions SET refunded_at'));
  assert.equal(q[1][0], null);
});

test('valore non booleano rifiutato; movimento non adatto → 404', async () => {
  assert.equal((await call({ id: '5' }, { refunded: 'si' })).code, 400);
  found = false;
  assert.equal((await call({ id: '5' }, { refunded: true })).code, 404);
});
