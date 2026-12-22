// 21/12 (James) : secours de 21:00 des fiches cachées du bot (bot-publish-scheduled.js) et règle du palier.
// Base simulée (fetch remplacé) : URL et clé FICTIVES.
process.env.SUPABASE_URL = 'https://exemple-fictif.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive-de-test';
const assert = require('assert');
const fs = require('fs'), path = require('path');
const { palierDeFiche } = require('../netlify/functions/lib/palier-fiche.js');

let fiches = [], legs = [], patches = [];
global.fetch = async (url, opts = {}) => {
  const u = decodeURIComponent(String(url));
  const rep = (b, ok = true, st = 200) => ({ ok, status: st, json: async () => b, text: async () => JSON.stringify(b) });
  const id = (/[?&]id=eq\.([^&]+)/.exec(u) || [])[1];
  if (u.includes('/rest/v1/tickets') && opts.method === 'PATCH') {
    const corps = JSON.parse(opts.body); const tk = fiches.find(f => f.id === id);
    if (!tk || (u.includes('published=eq.false') && tk.published) || (u.includes('secours_at=not.is.null') && tk.secours_at == null)) return rep([]);
    Object.assign(tk, corps); patches.push({ id, corps }); return rep([{ id }]);
  }
  if (u.includes('/rest/v1/tickets') && u.includes('secours_at=lte.')) {
    const lim = /secours_at=lte\.([^&]+)/.exec(u)[1];
    return rep(fiches.filter(f => !f.published && f.secours_at && f.secours_at <= lim));
  }
  if (u.includes('/rest/v1/tickets') && u.includes('id=neq.')) {
    const d = /play_date=eq\.([^&]+)/.exec(u)[1], sauf = /id=neq\.([^&]+)/.exec(u)[1];
    return rep(fiches.filter(f => f.play_date === d && f.id !== sauf && (f.published || f.scheduled_publish_at)));
  }
  if (u.includes('/rest/v1/ticket_legs')) { const t = /ticket_id=eq\.([^&]+)/.exec(u)[1]; return rep(legs.filter(l => l.ticket_id === t)); }
  throw new Error('requête inattendue : ' + u);
};
const { traiterSecours } = require('../netlify/functions/bot-publish-scheduled.js');
const BASE = 'https://exemple-fictif.supabase.co', T21 = '2026-12-22T02:00:00.000Z', APRES = '2026-12-22T02:03:00.000Z';
const bot = (id, type, extra) => Object.assign({ id, code: 'BOT-2026-12-22-FOOT-' + id, sport: 'foot', play_date: '2026-12-22', total_odd: 22.4, score_legs_count: 0, bot_type: type, status: 'pending', published: false, secours_at: T21 }, extra || {});
const leg = (t, k) => ({ ticket_id: t, kickoff_at: k || '2026-12-22T15:00:00Z' });

(async () => {
  let n = 0;
  const cas = async (titre, f) => { fiches = []; legs = []; patches = []; await f(); n++; console.log('  ✓ ' + titre); };

  await cas('rien publié pour ce palier à 21:00 -> la fiche du bot est publiée (une seule fois)', async () => {
    fiches = [bot('a', 'foot_p3')]; legs = [leg('a')];
    const b = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b.publiees, ['BOT-2026-12-22-FOOT-a']);
    assert.strictEqual(fiches[0].published, true); assert.strictEqual(fiches[0].secours_at, null);
    const b2 = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b2.publiees, []);
  });
  await cas('pas encore 21:00 -> rien', async () => {
    fiches = [bot('a', 'foot_p3')]; legs = [leg('a')];
    const b = await traiterSecours(BASE, '2026-12-22T01:55:00.000Z');
    assert.deepStrictEqual(b.publiees, []); assert.strictEqual(fiches[0].published, false);
  });
  await cas('ta grosse cote (MAN, cote 20) publiée -> la grosse cote du bot reste cachée', async () => {
    fiches = [bot('a', 'foot_p3'), { id: 'm', code: 'ADM-2026-12-22-FOOT-R2', sport: 'foot', play_date: '2026-12-22', total_odd: 20.15, score_legs_count: 0, published: true }];
    legs = [leg('a')];
    const b = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b.publiees, []); assert.strictEqual(fiches[0].published, false); assert.strictEqual(fiches[0].secours_at, null);
    assert.ok(/ADM-2026-12-22-FOOT-R2/.test(b.gardees[0]));
  });
  await cas('fiche palier 2 de Muse publiée -> palier 2 du bot caché ; palier 3 du bot publié', async () => {
    fiches = [bot('p2', 'foot_p2', { total_odd: 8.4 }), bot('p3', 'foot_p3'),
      { id: 'mu', code: 'MUSE201500-2026-12-22-FOOT-R1-P2', sport: 'foot', play_date: '2026-12-22', total_odd: 7.9, published: true }];
    legs = [leg('p2'), leg('p3')];
    const b = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b.publiees, ['BOT-2026-12-22-FOOT-p3']);
    assert.strictEqual(fiches[0].published, false);
  });
  await cas('fiche de Muse PROGRAMMÉE (pas encore publiée) compte aussi', async () => {
    fiches = [bot('p1', 'foot_p1', { total_odd: 3.1 }), { id: 'mu', code: 'MUSE201500-2026-12-22-FOOT-R1', sport: 'foot', play_date: '2026-12-22', total_odd: 2.9, published: false, scheduled_publish_at: '2026-12-22T10:00:00Z' }];
    legs = [leg('p1')];
    const b = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b.publiees, []); assert.strictEqual(fiches[0].published, false);
  });
  await cas('une autre date ne compte pas', async () => {
    fiches = [bot('a', 'foot_p3'), { id: 'x', code: 'ADM-2026-12-23-FOOT-R2', sport: 'foot', play_date: '2026-12-23', total_odd: 25, published: true }];
    legs = [leg('a')];
    assert.deepStrictEqual((await traiterSecours(BASE, APRES)).publiees, ['BOT-2026-12-22-FOOT-a']);
  });
  await cas('un match déjà commencé -> jamais publiée (reste cachée)', async () => {
    fiches = [bot('a', 'foot_p3')]; legs = [leg('a', '2026-12-22T01:00:00Z'), leg('a')];
    const b = await traiterSecours(BASE, APRES);
    assert.deepStrictEqual(b.publiees, []); assert.strictEqual(fiches[0].published, false); assert.strictEqual(fiches[0].secours_at, null);
  });
  await cas('« Garder cachée » (secours_at NULL) -> jamais reprise', async () => {
    fiches = [bot('a', 'foot_p3', { secours_at: null })]; legs = [leg('a')];
    assert.deepStrictEqual((await traiterSecours(BASE, APRES)).publiees, []);
  });
  await cas('déjà publiée à la main entre-temps -> rien envoyé une 2e fois', async () => {
    fiches = [bot('a', 'foot_p3', { published: true })]; legs = [leg('a')];
    assert.deepStrictEqual((await traiterSecours(BASE, APRES)).publiees, []); assert.strictEqual(patches.length, 0);
  });
  await cas('palier : règle serveur = règle de l\'admin (app.js), sur tous les cas', async () => {
    const src = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
    const m = /function palierFicheClient\(tk\)\{[^]*?\n  \}\n/.exec(src); assert.ok(m, 'palierFicheClient introuvable');
    const client = new Function(m[0] + '; return palierFicheClient;')();
    const exemples = [{ bot_type: 'foot_p2', total_odd: 3 }, { code: 'MUSE1-2026-12-22-FOOT-R1-P2', total_odd: 3 }, { code: 'MUSE1-2026-12-22-FOOT-R1', total_odd: 9 }, { code: 'MUSE1-2026-12-22-BASKET-R1', sport: 'basket', total_odd: 2 }, { code: 'MUSE1-2026-12-22-BASKET-R1', total_odd: 9 },
      { sport: 'basket', total_odd: 3 }, { sport: 'nba' }, { score_legs_count: 2, total_odd: 30 }, { code: 'BOT-X-FOOT-R3-EXACT' }, { total_odd: 3.99 }, { total_odd: 4 },
      { total_odd: 15.99 }, { total_odd: 16 }, { total_odd: null }, {}, { bot_type: 'inconnu', total_odd: 20 }];
    exemples.forEach(e => assert.strictEqual(client(e), palierDeFiche(e), JSON.stringify(e)));
    assert.strictEqual(palierDeFiche({ code: 'ADM-2026-12-22-FOOT-R2', total_odd: 20.15 }), 'foot_p3');
    assert.strictEqual(palierDeFiche({ total_odd: 3.9 }), 'foot_p1');
    assert.strictEqual(palierDeFiche({ code: 'MUSE1-2026-12-23-BASKET-R1', sport: 'basket', total_odd: 1.9 }), 'basket');
  });
  console.log(`secours-publication : ${n} cas OK`);
})().catch(e => { console.error('ÉCHEC', e); process.exit(1); });
