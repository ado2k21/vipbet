/* 01/12 — Vitrine Telegram : une fiche GAGNEE d'un plan superieur est aussi postee (carte « vitrine »)
   dans les groupes des plans plus bas. Base et Telegram simules (aucun appel reseau).
   Lancer : node tests/telegram-vitrine.test.js */
'use strict';
const assert = require('assert');
const R = require('../netlify/functions/telegram-relais.js').__test;

const LEGS = [
  { market: 'mk_score_exact', pick: 'Score exact : 2:0', odd: 7, match_label: 'Inter — Genoa', league: 'Coppa Italia', league_country: 'Italy', result: 'lost', position: 1 },
  { market: 'mk_score_exact', pick: 'Score exact : 3:0', odd: 7.5, match_label: 'GO Ahead Eagles — FC OSS', league: 'KNVB Beker', league_country: 'Netherlands', result: 'won', position: 2 },
  { market: 'mk_score_exact', pick: 'Score exact : 0:2', odd: 6.5, match_label: 'Numancia — Athletic Club', league: 'Copa del Rey', league_country: 'Spain', result: 'won', position: 3 }
];

function base(opts) {
  const o = Object.assign({ tickets: [], envois: [], vitrine: [], tableAbsente: false, echecEnvoi: false, legs: LEGS }, opts);
  const envoyes = [];
  const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
  global.fetch = async (url, init) => {
    const u = decodeURIComponent(String(url));
    const m = (init && init.method) || 'GET';
    const tid = (u.match(/ticket_id=eq\.([^&]+)/) || [])[1];
    const grp = Number((u.match(/groupe=eq\.(\d)/) || [])[1]);
    if (u.includes('/rest/v1/tickets?')) return json(200, o.tickets);
    if (u.includes('/rest/v1/plans?')) return json(200, [{ rank: 1, name: 'VIP 7 JOU' }, { rank: 2, name: 'VIP 21 JOU' }, { rank: 3, name: 'VIP 30 JOU' }, { rank: 4, name: 'LIFETIME VIP A VIE' }]);
    if (u.includes('/rest/v1/ticket_legs?')) return json(200, o.legs);
    if (u.includes('/rest/v1/error_log')) return json(201, null);
    if (u.includes('/rest/v1/telegram_envois?')) return json(200, o.envois.filter(x => x.ticket_id === tid));
    if (u.includes('/rest/v1/telegram_vitrine')) {
      if (o.tableAbsente) return json(404, { code: 'PGRST205' });
      if (m === 'GET') return json(200, o.vitrine.filter(x => x.ticket_id === tid));
      if (m === 'POST') {
        const b = JSON.parse(init.body);
        if (o.vitrine.some(x => x.ticket_id === b.ticket_id && x.groupe === b.groupe)) return json(201, []);
        o.vitrine.push(Object.assign({}, b)); return json(201, [b]);
      }
      if (m === 'PATCH') { o.vitrine.filter(x => x.ticket_id === tid && x.groupe === grp).forEach(x => Object.assign(x, JSON.parse(init.body))); return json(204, null); }
      if (m === 'DELETE') { o.vitrine = o.vitrine.filter(x => !(x.ticket_id === tid && x.groupe === grp && x.statut === 'envoi')); return json(204, null); }
    }
    throw new Error('URL inattendue ' + u);
  };
  const envoi = async (token, chat, texte, repondreA, image) => {
    if (o.echecEnvoi) return { ok: false, status: 400, description: 'refus simule' };
    envoyes.push({ chat, texte, repondreA, image: !!(image && image.png) }); return { ok: true, messageId: 100 + envoyes.length };
  };
  return { o, envoyes, envoi };
}
const cfg = (groupes) => ({ token: 't', groupes, url: 'https://x.supabase.co', cle: 'k' });
const G4 = { 1: '-1001', 2: '-1002', 3: '-1003', 4: '-1004' };
const G3 = { 1: '-1001', 2: '-1002', 3: '-1003' };
const exact = (extra) => Object.assign({ id: 'tk1', sport: 'foot', status: 'won', min_plan_rank: 3, total_odd: '341.25', legs_count: 3, score_legs_count: 3, play_date: '2026-12-02' }, extra);
const dormir = async () => {};

(async () => {
  let n = 0;
  const cas = async (nom, f) => { await f(); n++; console.log('ok', nom); };

  await cas('fiche plan 3 gagnee -> vitrine dans P1 et P2 seulement, sans reponse, avec image', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }, { ticket_id: 'tk1', groupe: 4, statut: 'envoye' }] });
    const out = await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.strictEqual(out.vitrines, 2);
    assert.deepStrictEqual(b.envoyes.map(e => e.chat).sort(), ['-1001', '-1002']);
    assert.ok(b.envoyes.every(e => e.image && e.repondreA === null));
    assert.ok(b.envoyes[0].texte.includes('DU PLAN VIP 30 JOU') && b.envoyes[0].texte.includes('GAGNÉE 2/3') && b.envoyes[0].texte.includes('COTE 48.75'));
    assert.ok(!/bot/i.test(b.envoyes[0].texte.replace(/vipbetcote/gi, '')));
    assert.ok(b.envoyes[0].texte.includes('aux plans <b>VIP 30 JOU et LIFETIME VIP A VIE</b>') && b.envoyes[0].texte.includes('Passez au plan VIP 30 JOU ou LIFETIME VIP A VIE'));
    assert.ok(b.o.vitrine.every(x => x.statut === 'envoye'));
    // 2e passage : rien de plus (jamais deux fois)
    const out2 = await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.strictEqual(out2.vitrines, 0); assert.strictEqual(b.envoyes.length, 2);
  });
  await cas('fiche du plan 1 -> aucune vitrine', async () => {
    const b = base({ tickets: [exact({ min_plan_rank: 1, total_odd: '2.28' })], envois: [{ ticket_id: 'tk1', groupe: 1, statut: 'envoye' }] });
    assert.strictEqual((await R.passageVitrine(cfg(G4), b.envoi, dormir, {})).vitrines, 0); assert.strictEqual(b.envoyes.length, 0);
  });
  await cas('fiche jamais postee dans un groupe -> aucune vitrine', async () => {
    const b = base({ tickets: [exact()], envois: [] });
    assert.strictEqual((await R.passageVitrine(cfg(G4), b.envoi, dormir, {})).vitrines, 0); assert.strictEqual(b.envoyes.length, 0);
  });
  await cas('groupe qui a deja recu la fiche elle-meme -> pas de vitrine chez lui', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 1, statut: 'envoye' }, { ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.deepStrictEqual(b.envoyes.map(e => e.chat), ['-1002']);
  });
  await cas('table telegram_vitrine absente (migration pas appliquee) -> rien, sans erreur', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }], tableAbsente: true });
    const out = await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.strictEqual(out.statut, 'table_absente'); assert.strictEqual(b.envoyes.length, 0);
  });
  await cas('TELEGRAM_VITRINE=off -> arret', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    const out = await R.passageVitrine(cfg(G4), b.envoi, dormir, { TELEGRAM_VITRINE: 'off' });
    assert.strictEqual(out.statut, 'desactive'); assert.strictEqual(b.envoyes.length, 0);
  });
  await cas('3 groupes (P3 recoit tout) : fiche Lifetime -> P1 et P2, nom LIFETIME', async () => {
    const b = base({ tickets: [exact({ min_plan_rank: 4 })], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    await R.passageVitrine(cfg(G3), b.envoi, dormir, {});
    assert.deepStrictEqual(b.envoyes.map(e => e.chat).sort(), ['-1001', '-1002']);
    assert.ok(b.envoyes[0].texte.includes('LIFETIME VIP A VIE'));
    assert.ok(b.envoyes[0].texte.includes('au plan <b>LIFETIME VIP A VIE</b>') && !b.envoyes[0].texte.includes('VIP 30 JOU ou'));
  });
  await cas('basket plan 1 a cote >= 16 (masque au rang 1) -> vitrine P1 avec le plan VIP 21 JOU', async () => {
    const legs = [{ market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 4.2, match_label: 'A — B', result: 'won', position: 1 }, { market: 'mk_basket_1x2', pick: 'Victoire : Away', odd: 4.1, match_label: 'C — D', result: 'won', position: 2 }];
    const b = base({ tickets: [exact({ sport: 'basket', min_plan_rank: 1, total_odd: '17.22', legs_count: 2, score_legs_count: 0 })], legs,
      envois: [{ ticket_id: 'tk1', groupe: 2, statut: 'envoye' }] });
    await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.deepStrictEqual(b.envoyes.map(e => e.chat), ['-1001']);
    assert.ok(b.envoyes[0].texte.includes('DU PLAN VIP 21 JOU'));
    assert.ok(b.envoyes[0].texte.includes('Passez au plan VIP 21 JOU, VIP 30 JOU ou LIFETIME VIP A VIE'));
  });
  await cas('echec d\'envoi -> reservation retiree (nouvel essai au passage suivant)', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }], echecEnvoi: true });
    const out = await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.strictEqual(out.vitrines, 0); assert.strictEqual(b.o.vitrine.length, 0);
  });
  await cas('selection encore en attente -> pas de vitrine', async () => {
    const legs = LEGS.map((l, i) => i === 0 ? Object.assign({}, l, { result: 'pending' }) : l);
    const b = base({ tickets: [exact()], legs, envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    assert.strictEqual((await R.passageVitrine(cfg(G4), b.envoi, dormir, {})).vitrines, 0);
  });
  await cas('un seul groupe configure -> rien', async () => {
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    assert.strictEqual((await R.passageVitrine(cfg({ 3: '-1003' }), b.envoi, dormir, {})).vitrines, 0);
  });
  await cas('basket plan 1 a cote >= 16 gagnee : carte « Fiche gagnee » dans P2, P3, P4 (comme avant) + vitrine dans P1', async () => {
    const legs = [{ market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 4.2, match_label: 'A — B', result: 'won', position: 1 }, { market: 'mk_basket_1x2', pick: 'Victoire : Away', odd: 4.1, match_label: 'C — D', result: 'won', position: 2 }];
    const tk = exact({ sport: 'basket', min_plan_rank: 1, total_odd: '17.22', legs_count: 2, score_legs_count: 0 });
    assert.deepStrictEqual([1, 2, 3, 4].filter(g => R.ficheVisiblePourGroupe(tk, g, G4)), [2, 3, 4]);
    const envois = [2, 3, 4].map(g => ({ ticket_id: 'tk1', groupe: g, statut: 'envoye', message_id: 50 + g, resultat: null }));
    const b = base({ tickets: [tk], legs, envois });
    const fBase = global.fetch;
    global.fetch = async (url, init) => {   // resultats : lecture des envois sans resultat + reservation
      const u = decodeURIComponent(String(url));
      if (u.includes('/rest/v1/telegram_envois?') && u.includes('resultat=is.null') && (!init || !init.method)) return { ok: true, status: 200, json: async () => envois };
      if (u.includes('/rest/v1/telegram_envois?') && init && init.method === 'PATCH') return { ok: true, status: 200, json: async () => [{}] };
      return fBase(url, init);
    };
    const res = await R.passageResultats(cfg(G4), b.envoi, dormir);
    assert.strictEqual(res.resultats, 3);
    assert.deepStrictEqual(b.envoyes.map(e => e.chat), ['-1002', '-1003', '-1004']);
    assert.ok(b.envoyes.every(e => e.image && e.repondreA && e.texte.includes('GAGNÉE')));
    global.fetch = fBase;
    const v = await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.strictEqual(v.vitrines, 1); assert.strictEqual(b.envoyes[3].chat, '-1001');
  });
  await cas('fiche jouee avant le 1/12 -> filtre play_date=gte.2026-12-01 dans la requete', async () => {
    const b = base({ tickets: [], envois: [] }); const fBase = global.fetch; let q = '';
    global.fetch = async (url, init) => { const u = decodeURIComponent(String(url)); if (u.includes('/rest/v1/tickets?')) q = u; return fBase(url, init); };
    await R.passageVitrine(cfg(G4), b.envoi, dormir, {}); global.fetch = fBase;
    assert.ok(q.includes('play_date=gte.2026-12-01') && q.includes('status=eq.won'));
  });
  await cas('score exact REEL du 1/12 (envoye P3, P4) -> vitrine P1 et P2', async () => {
    const b = base({ tickets: [exact({ play_date: '2026-12-01' })], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }, { ticket_id: 'tk1', groupe: 4, statut: 'envoye' }] });
    await R.passageVitrine(cfg(G4), b.envoi, dormir, {});
    assert.deepStrictEqual(b.envoyes.map(e => e.chat).sort(), ['-1001', '-1002']);
  });
  await cas('handler complet : fiches + resultats + vitrine, aucune erreur, aucun envoi en double', async () => {
    const relais = require('../netlify/functions/telegram-relais.js');
    Object.assign(process.env, { TELEGRAM_VIP_BOT_TOKEN: 't', TELEGRAM_VIP_CHAT_P1: '-1001', TELEGRAM_VIP_CHAT_P2: '-1002', TELEGRAM_VIP_CHAT_P3: '-1003',
      SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' });
    const b = base({ tickets: [exact()], envois: [{ ticket_id: 'tk1', groupe: 3, statut: 'envoye' }] });
    const fBase = global.fetch, appels = [];
    global.fetch = async (url, init) => {
      const u = decodeURIComponent(String(url));
      if (u.includes('api.telegram.org')) { appels.push(u); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }) }; }
      if (u.includes('/rest/v1/tickets?') && u.includes('status=eq.pending')) return { ok: true, status: 200, json: async () => [] };
      if (u.includes('/rest/v1/tickets?') && u.includes('status=in.(won,lost)')) return { ok: true, status: 200, json: async () => [] };
      return fBase(url, init);
    };
    const r1 = await relais.handler(); const c1 = JSON.parse(r1.body);
    assert.strictEqual(r1.statusCode, 200); assert.strictEqual(c1.statut, 'ok');
    assert.strictEqual(c1.vitrine.vitrines, 2); assert.strictEqual(appels.length, 2);
    const r2 = await relais.handler(); assert.strictEqual(JSON.parse(r2.body).vitrine.vitrines, 0); assert.strictEqual(appels.length, 2);
  });
  console.log(`\n${n} cas OK`);
})().catch(e => { console.error('ECHEC', e); process.exit(1); });
