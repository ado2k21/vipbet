/* 02/12 — Bouton « Laissez votre avis » sous la carte FICHE GAGNÉE des groupes VIP Telegram.
   Base et Telegram simulés (aucun appel réseau). Lancer : node tests/telegram-bouton-avis.test.js */
'use strict';
const assert = require('assert');
const R = require('../netlify/functions/telegram-relais.js').__test;

const ID = '26ae137f-9dfe-4e47-b019-c48f659f1610';
const LEGS = [
  { market: 'mk_1x2', pick: 'Victoire : 1', odd: 1.8, match_label: 'A — B', league: 'L1', league_country: 'France', result: 'won', position: 1 },
  { market: 'mk_1x2', pick: 'Victoire : 2', odd: 2.1, match_label: 'C — D', league: 'L1', league_country: 'France', result: 'won', position: 2 }
];
const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
function base(statut) {
  global.fetch = async (url, init) => {
    const u = decodeURIComponent(String(url)); const m = (init && init.method) || 'GET';
    if (u.includes('/rest/v1/tickets?')) return json(200, [{ id: ID, sport: 'foot', status: statut, total_odd: '3.78', legs_count: 2, score_legs_count: 0, play_date: '2026-12-02' }]);
    if (u.includes('/rest/v1/telegram_envois?') && m === 'GET') return json(200, [{ groupe: 1, message_id: 11 }, { groupe: 2, message_id: 22 }]);
    if (u.includes('/rest/v1/telegram_envois?') && m === 'PATCH') return json(200, [{ ok: 1 }]);
    if (u.includes('/rest/v1/ticket_legs?')) return json(200, LEGS.map(l => Object.assign({}, l, { result: statut === 'won' ? 'won' : 'lost' })));
    if (u.includes('/rest/v1/error_log')) return json(201, null);
    throw new Error('URL inattendue ' + u);
  };
}
const cfg = { token: 't', url: 'https://sb', cle: 'k', groupes: { 1: -1001, 2: -1002 } };
let ok = 0;
async function cas(nom, f) { await f(); ok++; console.log('OK  ', nom); }

(async () => {
  await cas('fiche GAGNÉE : bouton « avis » dans chaque groupe VIP, lien vers le formulaire du site', async () => {
    base('won'); const envois = [];
    await R.passageResultats(cfg, async (tok, chat, texte, rep, image) => { envois.push({ chat, rep, image }); return { ok: true, messageId: 9 }; }, async () => {});
    assert.strictEqual(envois.length, 2);
    envois.forEach(e => {
      assert.ok(e.image && e.image.png, 'carte image toujours envoyée');
      const b = e.image.clavier.inline_keyboard[0][0];
      assert.strictEqual(b.text, '⭐ Vous l\'avez jouée ? Laissez votre avis');
      assert.strictEqual(b.url, `https://vipbetcote.com/login?avis=${ID}`);
      assert.ok(!/BOT-|avis=/.test(e.image.legende), 'rien de nouveau dans le texte de la carte');
    });
  });
  await cas('fiche PERDUE : aucun bouton (inchangé)', async () => {
    base('lost'); const envois = [];
    await R.passageResultats(cfg, async (tok, chat, texte, rep, image) => { envois.push(image); return { ok: true }; }, async () => {});
    assert.strictEqual(envois.length, 2); envois.forEach(i => assert.ok(!i || !i.clavier));
  });
  await cas('TELEGRAM_BOUTON_AVIS=off : bouton retiré', async () => {
    process.env.TELEGRAM_BOUTON_AVIS = 'off'; base('won'); const envois = [];
    await R.passageResultats(cfg, async (tok, chat, texte, rep, image) => { envois.push(image); return { ok: true }; }, async () => {});
    envois.forEach(i => assert.ok(i && !i.clavier)); delete process.env.TELEGRAM_BOUTON_AVIS;
  });
  await cas('envoi Telegram : le bouton part avec la photo (reply_markup)', async () => {
    let corps = null;
    global.fetch = async (url, init) => { corps = init.body; return json(200, { ok: true, result: { message_id: 5 } }); };
    const r = await R.envoyerPhoto('t', -1001, { png: Buffer.from('x'), legende: 'L', clavier: R.clavierAvis({ id: ID }) }, 11);
    assert.ok(r.ok); assert.deepStrictEqual(JSON.parse(corps.get('reply_markup')), R.clavierAvis({ id: ID }));
    assert.ok(corps.get('reply_parameters'), 'toujours en réponse à la fiche');
  });
  await cas('photo sans bouton (autres cartes) : aucun reply_markup (inchangé)', async () => {
    let corps = null;
    global.fetch = async (url, init) => { corps = init.body; return json(200, { ok: true, result: { message_id: 5 } }); };
    await R.envoyerPhoto('t', -1001, { png: Buffer.from('x'), legende: 'L' }, 11);
    assert.strictEqual(corps.get('reply_markup'), null);
  });
  await cas('image impossible : message texte habituel + même bouton', async () => {
    let corps = null;
    global.fetch = async (url, init) => { corps = JSON.parse(init.body); return json(200, { ok: true, result: { message_id: 6 } }); };
    const r = await R.envoyerTelegram('t', -1001, 'texte', 11, { clavier: R.clavierAvis({ id: ID }) });
    assert.ok(r.ok); assert.strictEqual(corps.text, 'texte'); assert.deepStrictEqual(corps.reply_markup, R.clavierAvis({ id: ID }));
  });
  console.log(`\n${ok} cas OK`);
})().catch(e => { console.error('ECHEC :', e.stack); process.exit(1); });
