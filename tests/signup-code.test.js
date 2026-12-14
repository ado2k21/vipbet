'use strict';
/* 14/12 (#9, point 8e) — confirm-signup-code : tout code encore valide de l'adresse est accepté (pas seulement le dernier),
   essais ratés comptés ensemble (5 par code valide), succès -> tous les codes de l'adresse marqués utilisés.
   Faux Supabase en mémoire, aucun appel réseau. Valeurs FICTIVES uniquement.
   Lancer : node tests/signup-code.test.js */
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');
const h = c => crypto.createHash('sha256').update(c).digest('hex');

process.env.SUPABASE_URL = 'https://exemple-fictif.supabase.co/';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive';

let rows, patches;
global.fetch = async (url, opts = {}) => {
  const u = new URL(url);
  const table = u.pathname.split('/').pop();
  const ok = data => ({ ok: true, status: 200, json: async () => data, text: async () => '' });
  if (table === 'signup_codes' && (!opts.method || opts.method === 'GET')) {
    const email = u.searchParams.get('email').replace(/^eq\./, '');
    const lim = Number(u.searchParams.get('limit') || 1000);
    return ok(rows.filter(r => r.email === email && !r.consumed).sort((a, b) => b.created_at - a.created_at).slice(0, lim)
      .map(r => ({ id: r.id, code_hash: r.code_hash, expires_at: r.expires_at, attempts: r.attempts, consumed: r.consumed })));
  }
  if (table === 'signup_codes' && opts.method === 'PATCH') {
    const body = JSON.parse(opts.body); patches.push({ url: u.search, body });
    const id = u.searchParams.get('id'), email = u.searchParams.get('email');
    rows.forEach(r => {
      if (id && 'eq.' + r.id === id) Object.assign(r, body);
      if (email && 'eq.' + r.email === email && !r.consumed) Object.assign(r, body);
    });
    return ok([]);
  }
  if (table === 'profiles') return ok([{ email_verified: true }]);
  throw new Error('appel inattendu ' + url);
};

const { handler } = require(path.join(__dirname, '..', 'netlify', 'functions', 'confirm-signup-code.js'));
const appel = (email, code) => handler({ httpMethod: 'POST', body: JSON.stringify({ email, code }) }).then(r => ({ s: r.statusCode, b: JSON.parse(r.body) }));
const E = 'personne.fictive@example.com';
const dans = min => new Date(Date.now() + min * 60000).toISOString();
const code = (id, c, expMin, t, attempts = 0) => ({ id, email: E, code_hash: h(c), expires_at: dans(expMin), attempts, consumed: false, created_at: t });

let ok = 0;
async function cas(nom, f) { rows = []; patches = []; await f(); ok++; console.log('OK  ', nom); }

(async () => {
  await cas('un code plus ANCIEN mais encore valide est accepté (cas jeanbernald652)', async () => {
    rows = [code(1, '111111', 6, 1), code(2, '222222', 9, 2)];
    const r = await appel(E, '111111');
    assert.strictEqual(r.s, 200); assert.ok(r.b.ok);
    assert.ok(rows.every(x => x.consumed), 'tous les codes de l\'adresse sont marqués utilisés');
  });
  await cas('le dernier code marche toujours', async () => {
    rows = [code(1, '111111', 6, 1), code(2, '222222', 9, 2)];
    assert.strictEqual((await appel(E, '222222')).s, 200);
  });
  await cas('un code expiré est refusé, même s\'il est juste', async () => {
    rows = [code(1, '111111', -1, 1), code(2, '222222', 9, 2)];
    const r = await appel(E, '111111');
    assert.strictEqual(r.s, 400); assert.strictEqual(r.b.error, 'code_invalide');
  });
  await cas('seulement des codes expirés -> code_expire', async () => {
    rows = [code(1, '111111', -2, 1), code(2, '222222', -1, 2)];
    assert.strictEqual((await appel(E, '222222')).b.error, 'code_expire');
  });
  await cas('mauvais code -> essai compté sur le plus récent', async () => {
    rows = [code(1, '111111', 6, 1), code(2, '222222', 9, 2)];
    const r = await appel(E, '999999');
    assert.strictEqual(r.b.error, 'code_invalide');
    assert.strictEqual(rows.find(x => x.id === 2).attempts, 1); assert.strictEqual(rows.find(x => x.id === 1).attempts, 0);
  });
  await cas('1 code valide : 5 essais ratés puis blocage (comme avant)', async () => {
    rows = [code(1, '111111', 9, 1)];
    for (let i = 0; i < 5; i++) assert.strictEqual((await appel(E, '000000')).s, 400);
    const r = await appel(E, '111111');
    assert.strictEqual(r.s, 429); assert.strictEqual(r.b.error, 'trop_de_tentatives');
  });
  await cas('2 codes valides : 10 essais ratés au total, puis blocage', async () => {
    rows = [code(1, '111111', 6, 1, 5), code(2, '222222', 9, 2, 4)];
    assert.strictEqual((await appel(E, '000000')).s, 400);   // 10e essai raté
    assert.strictEqual((await appel(E, '111111')).s, 429);
  });
  await cas('un code d\'une AUTRE adresse n\'est jamais accepté', async () => {
    rows = [code(1, '111111', 9, 1), Object.assign(code(2, '333333', 9, 2), { email: 'autre.fictive@example.com' })];
    assert.strictEqual((await appel(E, '333333')).s, 400);
  });
  await cas('code déjà utilisé -> refusé', async () => {
    rows = [Object.assign(code(1, '111111', 9, 1), { consumed: true })];
    assert.strictEqual((await appel(E, '111111')).b.error, 'code_invalide');
  });
  await cas('format invalide -> 400 sans lecture en base', async () => {
    assert.strictEqual((await appel(E, '12ab')).b.error, 'code_invalide');
  });
  console.log(`\n${ok} cas OK`);
})().catch(e => { console.error(e); process.exit(1); });
