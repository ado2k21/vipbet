'use strict';
/* 30/11 (James : pas de fiche basket le 30/11, « faire la correction, sans bug ») — test de
   recupererMatchsBasketJour / recupererCoteParMatchBasket avec un faux réseau :
   - The Odds API >= 4 matchs NBA : SEULE (comportement d'avant, API-Sports jamais appelé) ;
   - The Odds API 1 à 3 matchs : + matchs API-Sports HORS NBA (jamais de doublon NBA), cotes de chaque
     match prises à SA source (NBA = mémoire The Odds API, jamais d'appel API-Sports pour lui) ;
   - The Odds API 0 match : API-Sports seul (comme avant) ; API-Sports en panne : The Odds API seule.
   Option VIEUX_BOT : compare au comportement de l'ancienne version (même faux réseau).
   Lancer : node tests/basket-source-mixte.test.js */
const assert = require('assert');
const path = require('path');
process.env.SUPABASE_URL = 'https://sb.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'k';
process.env.ODDS_API_KEY = 'odds'; process.env.API_SPORTS_KEY = 'as';

const DATE = '2026-12-01';
let SC = {};             // scénario courant
let appels = [];
function ev(i, heureUtc) {
  return { id: (i.toString(16) + 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6').slice(0, 32), sport_key: 'basketball_nba', commence_time: `2026-12-02T${heureUtc}:00:00Z`,
    home_team: 'Home' + i, away_team: 'Away' + i,
    bookmakers: [{ key: 'bk', title: 'BK', markets: [{ key: 'h2h', outcomes: [{ name: 'Home' + i, price: 1.6 }, { name: 'Away' + i, price: 2.3 }] }] }] };
}
function gameAS(id, league, heureLocale) {
  return { id, date: `${DATE}T${heureLocale}:00-05:00`, status: { short: 'NS' }, league: { id: league === 'NBA' ? 12 : 120, name: league },
    country: { name: league === 'NBA' ? 'USA' : 'Europe' }, teams: { home: { id: id * 10, name: 'H' + id }, away: { id: id * 10 + 1, name: 'A' + id } } };
}
const J = (b, st) => ({ ok: (st || 200) < 300, status: st || 200, headers: { get: () => null }, json: async () => b, text: async () => JSON.stringify(b) });
global.fetch = async (u, o) => {
  const url = String(u);
  appels.push(url);
  if (url.startsWith('https://sb.test')) {
    if (o && o.method && o.method !== 'GET') return J({}, 201);
    if (url.includes('/rpc/')) return J(true);
    return J([]);
  }
  if (url.includes('the-odds-api.com')) return J(SC.odds || []);
  if (url.includes('/games')) { if (SC.apiPanne) return J({ errors: { access: 'Your account is suspended' }, response: [] }); return J({ response: SC.as || [] }); }
  if (url.includes('/odds')) return J({ response: [{ game: { id: 1 }, bookmakers: [{ id: 1, name: 'B', bets: [{ id: 2, name: 'Home/Away', values: [{ value: 'Home', odd: '1.70' }, { value: 'Away', odd: '2.10' }] }] }] }] });
  return J({}, 404);
};

const bot = require('../netlify/functions/bot-generate-tickets-basket-background.js');
let ok = 0;
async function cas(nom, f) { await f(); ok++; console.log('OK  ', nom); }
const AS = [gameAS(501, 'NBA', '19:30'), gameAS(502, 'Euroleague', '13:00'), gameAS(503, 'ABA League', '12:00'), gameAS(504, 'BBL', '14:00')];
const appelsAS = () => appels.filter(u => u.includes('v1.basketball.api-sports.io') || u.includes('api-sports.io/games') || /\/games\?/.test(u));

(async () => {
  await cas('The Odds API >= 4 matchs NBA : The Odds API SEULE, API-Sports jamais appelé', async () => {
    SC = { odds: [ev(1, '00'), ev(2, '00'), ev(3, '01'), ev(4, '01')], as: AS }; appels = []; bot.resetStatsBasket();
    const l = await bot.recupererMatchsBasketJour(DATE);
    assert.strictEqual(l.length, 4); assert.strictEqual(bot.stats.sourceBasket, 'odds-api');
    assert.strictEqual(appels.filter(u => /\/games/.test(u) && !u.includes('the-odds-api')).length, 0);
  });
  await cas('The Odds API 1 match (cas du 29/11) : + matchs API-Sports HORS NBA, sans doublon', async () => {
    SC = { odds: [ev(1, '00')], as: AS }; appels = []; bot.resetStatsBasket();
    const l = await bot.recupererMatchsBasketJour(DATE);
    assert.strictEqual(bot.stats.sourceBasket, 'mixte');
    assert.strictEqual(l.length, 4, 'NBA The Odds API (1) + 3 matchs hors NBA');
    assert.strictEqual(l.filter(g => (g.league && g.league.name) === 'NBA').length, 1, 'une seule NBA (celle de The Odds API)');
    assert.ok(!l.some(g => g.id === 501), 'NBA API-Sports écartée (doublon)');
    // cotes : NBA -> mémoire The Odds API (aucun appel /odds) ; Europe -> API-Sports /odds
    const nba = l.find(g => g.league.name === 'NBA');
    appels = [];
    const c1 = await bot.recupererCoteParMatchBasket(nba.id);
    assert.ok(c1 && c1.bookmakers, 'cotes NBA en mémoire');
    assert.strictEqual(appels.filter(u => u.includes('/odds?')).length, 0, 'aucun appel API-Sports pour le match NBA');
    const c2 = await bot.recupererCoteParMatchBasket(502);
    assert.ok(c2, 'cotes Euroleague via API-Sports');
    assert.ok(appels.some(u => u.includes('/odds') && u.includes('game=502')), 'appel API-Sports /odds pour 502');
  });
  await cas('The Odds API 0 match : API-Sports seul (comme avant)', async () => {
    SC = { odds: [], as: AS }; appels = []; bot.resetStatsBasket();
    const l = await bot.recupererMatchsBasketJour(DATE);
    assert.strictEqual(bot.stats.sourceBasket, 'api-sports'); assert.strictEqual(l.length, 4);
  });
  await cas('The Odds API 2 matchs + API-Sports en panne : The Odds API seule (comme avant)', async () => {
    SC = { odds: [ev(1, '00'), ev(2, '01')], as: AS, apiPanne: true }; appels = []; bot.resetStatsBasket();
    const l = await bot.recupererMatchsBasketJour(DATE);
    assert.strictEqual(bot.stats.sourceBasket, 'odds-api'); assert.strictEqual(l.length, 2);
    const c = await bot.recupererCoteParMatchBasket(l[0].id); assert.ok(c);
  });
  await cas('jour sans NBA : 3 matchs maximum', async () => { assert.strictEqual(bot.MAX_SELECTIONS_SANS_NBA, 3); });

  const VIEUX = process.env.VIEUX_BOT;
  if (VIEUX) {
    await cas('ANCIENNE version, cas du 29/11 : 1 seul match (cause reproduite)', async () => {
      const ancien = require(path.resolve(VIEUX));
      SC = { odds: [ev(1, '00')], as: AS }; appels = []; ancien.resetStatsBasket();
      const l = await ancien.recupererMatchsBasketJour(DATE);
      assert.strictEqual(l.length, 1); assert.strictEqual(ancien.stats.sourceBasket, 'odds-api');
    });
    await cas('ANCIENNE version vs nouvelle, >= 4 NBA : listes identiques', async () => {
      const ancien = require(path.resolve(VIEUX));
      SC = { odds: [ev(1, '00'), ev(2, '00'), ev(3, '01'), ev(4, '01'), ev(5, '02')], as: AS };
      ancien.resetStatsBasket(); const a = await ancien.recupererMatchsBasketJour(DATE);
      bot.resetStatsBasket(); const n = await bot.recupererMatchsBasketJour(DATE);
      assert.deepStrictEqual(n.map(g => g.id), a.map(g => g.id));
    });
  }
  console.log(`\n${ok} cas OK`);
})().catch(e => { console.error('ECHEC :', e.message); process.exit(1); });
