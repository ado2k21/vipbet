'use strict';
/* 28/12 (James) : MonCash automatique refusé sans aucune trace (le rollback effaçait le journal).
   Le refus du prestataire doit être gardé dans payment_events (payment_id null), et rien d'autre ne change :
   paiement + abonnement supprimés, réponse 502 au navigateur. Valeurs FICTIVES. */
const assert = require('assert');
Object.assign(process.env, {
  SUPABASE_URL: 'https://exemple-fictif.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'cle-fictive',
  PLOPPLOP_BASE_URL: 'https://prestataire-fictif.test', PLOPPLOP_CLIENT_ID: 'id-fictif',
  PLOPPLOP_CLIENT_SECRET: 'secret-fictif', PLOPPLOP_WEBHOOK_SECRET: 'wh-fictif', RATE_LIMIT_ACTIF: '0'
});
let inserts, deletes, prestataire;
global.fetch = async (url, opt) => {
  const u = String(url), m = (opt && opt.method) || 'GET';
  const rep = (s, b) => ({ ok: s < 300, status: s, headers: { get: () => null }, json: async () => b, text: async () => JSON.stringify(b) });
  if (u.includes('/auth/v1/user')) return rep(200, { id: 'u-fictif' });
  if (u.includes('/rpc/')) return rep(200, {});
  if (u.startsWith('https://prestataire-fictif.test')) return prestataire();
  if (m === 'DELETE') { deletes.push(u); return rep(204, null); }
  if (m === 'POST') {
    const b = JSON.parse(opt.body); inserts.push({ u, b });
    if (u.includes('/subscriptions')) return rep(201, [{ id: 'abo-1' }]);
    if (u.includes('/payments')) return rep(201, [{ id: 'pay-1' }]);
    return rep(201, [{}]);
  }
  if (u.includes('/profiles')) return rep(200, [{ id: 'u-fictif', suspended_at: null, email_verified: true }]);
  if (u.includes('/plans')) return rep(200, [{ id: 'p1', price_htg: 249, duration_days: 7, active: true }]);
  if (u.includes('/payments')) return rep(200, []);
  return rep(200, []);
};
const fn = require('../netlify/functions/paiement-create.js');
const appel = () => fn.handler({ httpMethod: 'POST', headers: { authorization: 'Bearer jeton-fictif' }, body: JSON.stringify({ plan_id: 'p1', method: 'moncash' }) });
(async () => {
  let ok = 0;
  // 1) Refus du prestataire (réponse status:false)
  inserts = []; deletes = [];
  prestataire = () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => JSON.stringify({ status: false, message: 'MonCash indisponible' }) });
  let r = await appel(); let b = JSON.parse(r.body);
  assert.strictEqual(r.statusCode, 502, r.body); assert.strictEqual(b.ok, false);
  assert.ok(deletes.some(d => d.includes('/payments')) && deletes.some(d => d.includes('/subscriptions')), 'rollback');
  let ev = inserts.filter(i => i.u.includes('/payment_events')).map(i => i.b);
  const refus = ev.find(e => e.event === 'create_refused');
  assert.ok(refus, JSON.stringify(ev)); assert.strictEqual(refus.payment_id, null);
  assert.strictEqual(refus.message, 'MonCash indisponible'); assert.strictEqual(refus.payload.methode, 'moncash');
  // la trace est écrite APRÈS la suppression (sinon effacée par la cascade)
  ok++; console.log('OK   refus prestataire gardé (create_refused, payment_id null) + rollback');
  // 2) Prestataire injoignable (exception)
  inserts = []; deletes = [];
  prestataire = () => { throw new Error('connexion refusée'); };
  r = await appel();
  assert.strictEqual(r.statusCode, 502); assert.strictEqual(JSON.parse(r.body).code, 'PRESTATAIRE_INJOIGNABLE');
  ev = inserts.filter(i => i.u.includes('/payment_events')).map(i => i.b);
  const err = ev.find(e => e.event === 'create_error');
  assert.ok(err && err.payment_id === null && /connexion refusée/.test(err.message), JSON.stringify(ev));
  ok++; console.log('OK   prestataire injoignable gardé (create_error, payment_id null)');
  console.log(ok + ' cas OK');
})().catch(e => { console.error('ECHEC', e && e.message); process.exit(1); });
