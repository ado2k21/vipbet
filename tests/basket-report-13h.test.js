'use strict';
/* 02/12 (James : « quand il y a des matchs NBA sans cote, on laisse la fiche pour 13h ; à l'inverse la
   fiche est créée comme d'habitude ») — test du handler basket avec une fausse horloge et un faux réseau.
   Lancer : node tests/basket-report-13h.test.js
   Option VIEUX_BOT=chemin : rejoue les cas « comme d'habitude » sur l'ancienne version (même résultat). */
const assert = require('assert');
const path = require('path');
process.env.SUPABASE_URL = 'https://sb.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
process.env.ODDS_API_KEY = 'odds'; process.env.API_SPORTS_KEY = 'as';

// Fausse horloge + pauses instantanées
const VraiDate = Date; let MAINTENANT = VraiDate.now();
global.Date = class extends VraiDate { constructor(...a) { if (a.length) super(...a); else super(MAINTENANT); } static now() { return MAINTENANT; } };
const vraiSetTimeout = setTimeout; global.setTimeout = (f, ms, ...a) => vraiSetTimeout(f, ms > 1000 ? 0 : ms, ...a);

const D = '2026-12-02';
let SC = {}, appels = [], tickets = [], journaux = [], cache = new Map();
function evNBA(i, heureUtc, jourUtc, avecCote) {
  return { id: (i.toString(16) + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6').slice(0, 32), sport_key: 'basketball_nba',
    commence_time: `${jourUtc}T${heureUtc}:00Z`, home_team: 'Home' + i, away_team: 'Away' + i,
    bookmakers: avecCote === false ? [] : [{ key: 'bk', title: 'BK', markets: [
      { key: 'h2h', outcomes: [{ name: 'Home' + i, price: 1.5 + i / 50 }, { name: 'Away' + i, price: 2.5 }] },
      { key: 'totals', outcomes: [{ name: 'Over', price: 1.9, point: 221.5 }, { name: 'Under', price: 1.9, point: 221.5 }] }] }] };
}
function gameAS(id, league, heureLocale) {
  return { id, date: `${D}T${heureLocale}:00-05:00`, status: { short: 'NS' }, league: { id: league === 'NBA' ? 12 : 120, name: league },
    country: { name: league === 'NBA' ? 'USA' : 'Europe' }, teams: { home: { id: id * 10, name: 'H' + id }, away: { id: id * 10 + 1, name: 'A' + id } } };
}
const oddsAS = id => ({ game: { id }, bookmakers: [{ id: 1, name: 'B', bets: [{ id: 2, name: 'Home/Away', values: [{ value: 'Home', odd: '1.65' }, { value: 'Away', odd: '2.20' }] }] }] });
const J = (b, st) => ({ ok: (st || 200) < 300, status: st || 200, headers: { get: () => null }, json: async () => b, text: async () => JSON.stringify(b) });
global.fetch = async (u, o) => {
  const url = String(u); appels.push(url);
  const m = (o && o.method) || 'GET';
  if (url.startsWith('https://sb.test')) {
    if (url.includes('/rpc/cache_api_fixtures_upsert')) { const b = JSON.parse(o.body); if (SC.cachePanne && String(b.p_cle).startsWith('report-nba')) return J({ message: 'panne' }, 500); cache.set(b.p_cle, { payload: b.p_payload, fetched_at: new VraiDate(MAINTENANT).toISOString() }); return J(null); }
    if (url.includes('/rpc/increment_api_quota')) return J({ quota_restant: 50 });
    if (url.includes('/rpc/')) return J(true);
    if (m === 'POST' && /\/rest\/v1\/tickets$/.test(url)) { const b = JSON.parse(o.body)[0]; tickets.push(b); return J([{ id: '11111111-1111-1111-1111-111111111111', ...b }], 201); }
    if (m === 'POST' && /\/rest\/v1\/bot_run_log$/.test(url)) { journaux.push(JSON.parse(o.body)[0].stats); return J([], 201); }
    if (m !== 'GET') return J([], 201);
    if (url.includes('api_fixtures_cache')) { const cle = decodeURIComponent((/cle=eq\.([^&]+)/.exec(url) || [])[1] || ''); return J(cache.has(cle) ? [cache.get(cle)] : []); }
    if (url.includes('/rest/v1/tickets?') && url.includes('source=eq.bot')) return J(SC.fichesExistantes || []);
    return J([]);
  }
  if (url.includes('the-odds-api.com')) return J(SC.odds || []);
  if (url.includes('/games')) { const d = new URL(url).searchParams.get('date'); return J({ response: d === D ? (SC.as || []) : [] }); }
  if (url.includes('/odds')) { const g = Number(new URL(url).searchParams.get('game')); return J({ response: (SC.coteAS || []).includes(g) ? [oddsAS(g)] : [] }); }
  return J({}, 404);
};

const H19 = Date.UTC(2026, 11, 2, 0, 5);   // 01/12 19:05 Haïti -> fiche du 02/12
const H1915 = Date.UTC(2026, 11, 2, 0, 20);
const H22 = Date.UTC(2026, 11, 2, 3, 5);   // 01/12 22:05 Haïti
const H13 = Date.UTC(2026, 11, 2, 18, 5);  // 02/12 13:05 Haïti
const H1330 = Date.UTC(2026, 11, 2, 18, 35);
const H10 = Date.UTC(2026, 11, 2, 15, 5);  // 02/12 10:05 Haïti
const bot = require('../netlify/functions/bot-generate-tickets-basket-background.js');
let ok = 0;
async function cas(nom, f) { SC = {}; appels = []; tickets = []; journaux = []; cache = new Map(); await f(); ok++; console.log('OK  ', nom); }
const lancer = async (t, mod) => { MAINTENANT = t; return (mod || bot).handler({ queryStringParameters: {} }); };
const appelsOddsAS = () => appels.filter(u => u.includes('/odds?game=')).map(u => Number(new URL(u).searchParams.get('game')));
const silence = f => async (...a) => { const l = console.log; console.log = () => {}; try { return await f(...a); } finally { console.log = l; } };
const run = silence(lancer);

// Matchs du 02/12 : 3 NBA le soir (sans cote à 19h la veille) + 2 Euroleague (cotés)
const AS = [gameAS(501, 'NBA', '19:30'), gameAS(502, 'NBA', '20:00'), gameAS(503, 'NBA', '21:00'), gameAS(601, 'Euroleague', '13:45'), gameAS(602, 'Euroleague', '15:00')];

(async () => {
  await cas('19h : matchs NBA sans cote -> AUCUNE fiche, reportée à 13h ; seules les cotes NBA sont lues', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] };
    const r = await run(H19);
    assert.ok(/reportée à 13h/.test(r.body), r.body);
    assert.strictEqual(tickets.length, 0);
    assert.ok(cache.has(`report-nba-13h:${D}`));
    assert.deepStrictEqual(appelsOddsAS().sort(), [501, 502, 503], 'seulement les cotes NBA, jamais Euroleague');
    assert.strictEqual(journaux.length, 1); assert.strictEqual(journaux[0].reporte13h, D);
    assert.deepStrictEqual(journaux[0].reportNBA, { matchsNBA: 3, matchsNBAOddsApi: 3, matchsNBACotes: 0, reporte: true });
  });
  await cas('19h : marqueur de report non enregistré -> PAS de report, fiche faite ce soir (jamais un jour sans fiche)', async () => {
    SC = { odds: [], as: AS.concat([gameAS(603, 'BBL', '16:30')]), coteAS: [601, 602, 603], cachePanne: true };
    const r = await run(H19);
    assert.strictEqual(tickets.length, 1, r.body); assert.strictEqual(tickets[0].code, `BOT-${D}-BASKET-R1`);
    assert.ok(journaux[0].erreurs.some(e => /report 13h impossible/.test(e)));
  });
  await cas('19h15 puis 22h après un report : rien, aucun appel API, aucun journal', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] };
    await run(H19); appels = []; journaux = [];
    for (const t of [H1915, H22]) {
      const r = await run(t);
      assert.ok(/reportée à 13h/.test(r.body), r.body);
    }
    assert.strictEqual(appels.filter(u => !u.startsWith('https://sb.test')).length, 0);
    assert.strictEqual(journaux.length, 0); assert.strictEqual(tickets.length, 0);
  });
  await cas('10h le jour même : rien (on attend 13h)', async () => {
    SC = { odds: [], as: AS };
    await run(H19); appels = []; journaux = [];
    const r = await run(H10);
    assert.ok(/Hors fenêtre/.test(r.body), r.body); assert.strictEqual(appels.length, 0);
  });
  await cas('13h après report, cotes NBA publiées : LA fiche du jour, 100 % NBA, code habituel', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] };
    await run(H19); tickets = []; journaux = [];
    SC = { odds: [evNBA(1, '00:30', '2026-12-03'), evNBA(2, '01:00', '2026-12-03'), evNBA(3, '02:00', '2026-12-03'), evNBA(4, '02:30', '2026-12-03')], as: AS, coteAS: [601, 602] };
    const r = await run(H13);
    assert.strictEqual(tickets.length, 1, r.body + ' ' + JSON.stringify(journaux.map(j => j.erreurs)));
    assert.strictEqual(tickets[0].code, `BOT-${D}-BASKET-R1`); assert.strictEqual(tickets[0].play_date, D);
    assert.strictEqual(journaux[0].passage13h, true); assert.strictEqual(journaux[0].nba.ficheNBA, true);
    console.log('      ->', r.body);
  });
  await cas('13h après report, NBA toujours sans cote : pas de fiche, nouvel essai 30 min plus tard', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] };
    await run(H19); tickets = []; journaux = []; appels = [];
    const r = await run(H13);
    assert.ok(/nouvel essai/.test(r.body), r.body); assert.strictEqual(tickets.length, 0);
    assert.strictEqual(appels.filter(u => u.includes('the-odds-api.com')).length, 1, 'The Odds API relue en direct');
    assert.ok(!appelsOddsAS().some(id => id > 600), 'aucune cote hors NBA lue tant que la fiche n\'est pas décidée');
  });
  await cas('13h15 / 13h45 : aucun essai (seulement :00 et :30)', async () => {
    SC = { odds: [], as: AS }; await run(H19); appels = []; journaux = [];
    for (const t of [Date.UTC(2026, 11, 2, 18, 20), Date.UTC(2026, 11, 2, 18, 50)]) {
      const r = await run(t); assert.ok(/:00 et :30/.test(r.body), r.body);
    }
    assert.strictEqual(appels.length, 0); assert.strictEqual(journaux.length, 0);
  });
  await cas('essais 13h -> 14h : cotes NBA sorties à 14h -> fiche à 14h (The Odds API relue à chaque essai)', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] }; await run(H19); tickets = []; appels = [];
    await run(H13); await run(H1330);
    assert.strictEqual(tickets.length, 0);
    SC.odds = [evNBA(1, '00:30', '2026-12-03'), evNBA(2, '01:00', '2026-12-03'), evNBA(3, '02:00', '2026-12-03')];
    const r = await run(Date.UTC(2026, 11, 2, 19, 5));
    assert.strictEqual(tickets.length, 1, r.body); assert.strictEqual(tickets[0].code, `BOT-${D}-BASKET-R1`);
    assert.strictEqual(appels.filter(u => u.includes('the-odds-api.com')).length, 3);
  });
  await cas('quota : 7 essais sans cote NBA (13h -> 16h) restent très loin du plafond', async () => {
    SC = { odds: [], as: AS.concat([gameAS(603, 'BBL', '17:30'), gameAS(604, 'ABA League', '18:00')]), coteAS: [601, 602, 603, 604] };
    await run(H19); const veille = appels.filter(u => u.includes('api-sports.io')).length; appels = []; tickets = [];
    for (let k = 0; k < 7; k++) await run(Date.UTC(2026, 11, 2, 18 + Math.floor(k / 2), (k % 2) * 30 + 5));
    const as = appels.filter(u => u.includes('api-sports.io')).length, odds = appels.filter(u => u.includes('the-odds-api.com')).length;
    console.log(`      -> API-Sports : veille ${veille} + 13h-16h ${as} appels (plafond 75) ; The Odds API : ${odds} appels`);
    assert.ok(veille + as <= 45, `${veille + as}`); assert.strictEqual(odds, 7);
  });
  await cas('16h, dernier essai, NBA toujours sans cote : fiche faite avec les autres matchs (si possible)', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] }; await run(H19); tickets = []; journaux = [];
    SC = { odds: [], as: AS.concat([gameAS(603, 'BBL', '17:30'), gameAS(604, 'ABA League', '18:00')]), coteAS: [601, 602, 603, 604] };
    const r = await run(Date.UTC(2026, 11, 2, 21, 5));
    assert.strictEqual(tickets.length, 1, r.body + ' ' + JSON.stringify(journaux.map(j => j.erreurs)));
    assert.ok(!appelsOddsAS().includes(601) && !appelsOddsAS().includes(602), 'matchs de l\'après-midi déjà trop proches');
    assert.strictEqual(journaux[0].dernierEssaiReport, true);
  });
  await cas('16h, dernier essai, NBA sans cote et plus aucun autre match : AUCUNE fiche, proprement (pas de plantage)', async () => {
    SC = { odds: [], as: AS, coteAS: [601, 602] }; await run(H19); tickets = []; journaux = [];
    const r = await run(Date.UTC(2026, 11, 2, 21, 5));
    assert.strictEqual(r.statusCode, 200); assert.strictEqual(tickets.length, 0, r.body);
    assert.strictEqual(journaux.length, 1); assert.strictEqual(journaux[0].fichesPubliees, 0);
    console.log('      ->', r.body);
  });
  await cas('16h15 : fenêtre terminée, rien', async () => {
    SC = { odds: [], as: AS }; await run(H19); appels = [];
    const r = await run(Date.UTC(2026, 11, 2, 21, 20));
    assert.ok(/Hors fenêtre/.test(r.body), r.body); assert.strictEqual(appels.length, 0);
  });
  await cas('13h SANS report (fiche faite la veille) : rien, aucun appel, aucun journal', async () => {
    const r = await run(H13);
    assert.ok(/aucune fiche basket reportée/.test(r.body), r.body);
    assert.strictEqual(appels.filter(u => !u.includes('api_fixtures_cache')).length, 0); assert.strictEqual(journaux.length, 0);
  });
  await cas('13h30 après publication à 13h : « déjà généré », rien de plus', async () => {
    SC = { odds: [], as: AS }; await run(H19);
    SC = { fichesExistantes: [{ id: 'x' }], as: AS }; tickets = [];
    const r = await run(H1330);
    assert.ok(/Déjà généré/.test(r.body), r.body); assert.strictEqual(tickets.length, 0);
  });

  // ---- 03/12 (James) : cas réel du 02/12 au soir. 3 matchs NBA prévus le lendemain (API-Sports), mais
  // The Odds API n'en listait qu'UN (le seul déjà coté) -> l'ancienne version comptait 1 match NBA et
  // ne reportait pas. Désormais : 3 prévus, 1 coté -> reportée à 13h.
  const EUROS = [601, 602, 603, 604, 605, 606, 607, 608].map((id, i) => gameAS(id, ['Euroleague', 'BBL', 'ABA League', 'NBL'][i % 4], `${String(12 + (i % 6)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`));
  await cas('03/12 (cas réel) : 3 NBA prévus, 1 seul listé et coté chez The Odds API -> reportée à 13h', async () => {
    SC = { odds: [evNBA(1, '00:40', '2026-12-03')], as: AS.concat(EUROS), coteAS: EUROS.map(g => g.id) };
    const r = await run(H19);
    assert.ok(/reportée à 13h/.test(r.body), r.body);
    assert.strictEqual(tickets.length, 0);
    assert.deepStrictEqual(journaux[0].reportNBA, { matchsNBA: 3, matchsNBAOddsApi: 1, matchsNBACotes: 1, reporte: true });
    assert.strictEqual(journaux[0].sourceBasket, 'mixte');
  });
  await cas('03/12 : 1 seul NBA prévu (coté) -> pas de report, fiche ce soir comme d\'habitude', async () => {
    SC = { odds: [evNBA(1, '00:40', '2026-12-03')], as: [gameAS(501, 'NBA', '19:40')].concat(EUROS), coteAS: EUROS.map(g => g.id) };
    const r = await run(H19);
    assert.strictEqual(tickets.length, 1, r.body); assert.ok(!cache.has(`report-nba-13h:${D}`));
  });
  // ---- « Comme d'habitude » : comparaison avec l'ancienne version si fournie
  const COMME_AVANT = [
    ['19h : 4 matchs NBA cotés -> fiche créée à 19h comme d\'habitude', () => ({ odds: [evNBA(1, '00:30', '2026-12-03'), evNBA(2, '01:00', '2026-12-03'), evNBA(3, '02:00', '2026-12-03'), evNBA(4, '02:30', '2026-12-03')], as: AS, coteAS: [601, 602] })],
    ['19h : aucun match NBA -> fiche créée à 19h comme d\'habitude', () => ({ odds: [], as: [gameAS(601, 'Euroleague', '13:45'), gameAS(602, 'Euroleague', '15:00'), gameAS(603, 'BBL', '16:30')], coteAS: [601, 602, 603] })],
    ['19h : 1 seul match NBA (sans cote) -> pas de report, fiche comme d\'habitude', () => ({ odds: [], as: [gameAS(501, 'NBA', '19:30'), gameAS(601, 'Euroleague', '13:45'), gameAS(602, 'Euroleague', '15:00'), gameAS(603, 'BBL', '16:30')], coteAS: [601, 602, 603] })],
    ['19h : 2 NBA cotés sur 3 -> fiche à 19h comme d\'habitude', () => ({ odds: [], as: AS, coteAS: [501, 502, 601, 602] })]
  ];
  const VIEUX = process.env.VIEUX_BOT ? require(path.resolve(process.env.VIEUX_BOT)) : null;
  for (const [nom, scen] of COMME_AVANT) {
    await cas(nom, async () => {
      SC = scen(); const r = await run(H19);
      assert.strictEqual(tickets.length, 1, r.body); assert.strictEqual(tickets[0].code, `BOT-${D}-BASKET-R1`);
      assert.ok(!cache.has(`report-nba-13h:${D}`));
      if (VIEUX) {
        const nouveau = { legs: tickets[0].legs_count, cote: tickets[0].total_odd };
        tickets = []; cache = new Map(); SC = scen(); VIEUX.resetStatsBasket();
        await run(H19, VIEUX);
        assert.strictEqual(tickets.length, 1);
        assert.deepStrictEqual({ legs: tickets[0].legs_count, cote: tickets[0].total_odd }, nouveau, 'même fiche que l\'ancienne version');
      }
    });
  }
  console.log(`\n${ok} cas OK${VIEUX ? ' (dont comparaison avec l\'ancienne version)' : ''}`);
})().catch(e => { console.error('ECHEC :', e.stack); process.exit(1); });
