/* 16/12 puis 17/12 (James) : « total points NBA 1,70 plafond, total hors NBA 1,50 ».
   Appelle la VRAIE fonction du bot (extraireMarchesBasket) avec un faux match (valeurs fictives).
   Totaux de points (match, domicile, extérieur) : <= 1,50 hors NBA, <= 1,70 en NBA.
   Victoires (vainqueur) : inchangées partout (jusqu'à 2,90). */
const assert = require('assert');
const bot = require('../netlify/functions/bot-generate-tickets-basket-background.js');

let ok = 0;
const cas = (nom, f) => { f(); ok++; console.log('OK   ' + nom); };

// Match à 19 h 00 heure d'Haïti le 20/12/2026 (= 00 h 00 UTC le 21/12).
const DATE = '2026-12-20';
const infos = ligue => ({ gameId: 1, league: ligue, leagueCountry: 'X', kickoffUtc: '2026-12-21T00:00:00Z',
  equipeDomicileId: null, equipeExterieurId: null });
// Côté nettement favori à chaque ligne (l'autre côté plus cher d'au moins 0,15).
const odds = { bookmakers: [{ id: 8, bets: [
  { id: 2, values: [{ value: 'Home', odd: '1.80' }, { value: 'Away', odd: '2.10' }] },
  { id: 4, values: [
    { value: 'Over 150.5', odd: '1.40' }, { value: 'Under 150.5', odd: '2.80' },
    { value: 'Over 153.5', odd: '1.50' }, { value: 'Under 153.5', odd: '2.50' },
    { value: 'Over 155.5', odd: '1.51' }, { value: 'Under 155.5', odd: '2.40' },
    { value: 'Over 160.5', odd: '1.70' }, { value: 'Under 160.5', odd: '2.10' },
    { value: 'Over 165.5', odd: '1.71' }, { value: 'Under 165.5', odd: '2.05' } ] }
] }] };
const totaux = r => r.filter(b => b.market === 'mk_basket_total').map(b => b.odd).sort();

cas('plafonds exportés : 1,50 hors NBA, 1,70 NBA', () => {
  assert.strictEqual(bot.PLAFOND_POINTS_HORS_NBA, 1.50);
  assert.strictEqual(bot.PLAFOND_POINTS_NBA, 1.70);
});
cas('hors NBA : totaux 1,40 et 1,50 gardés ; 1,51, 1,70 et 1,71 refusés', () => {
  const r = bot.extraireMarchesBasket(odds, DATE, infos('Euroleague'), null);
  assert.deepStrictEqual(totaux(r), [1.4, 1.5]);
});
cas('NBA : totaux jusqu\'à 1,70 gardés ; 1,71 refusé', () => {
  const r = bot.extraireMarchesBasket(odds, DATE, infos('NBA'), null);
  assert.deepStrictEqual(totaux(r), [1.4, 1.5, 1.51, 1.7]);
});
cas('victoire 1,80 : toujours proposée, NBA comme hors NBA (inchangé)', () => {
  for (const l of ['NBA', 'Euroleague']) {
    const r = bot.extraireMarchesBasket(odds, DATE, infos(l), null);
    assert.ok(r.some(b => b.market === 'mk_basket_1x2' && b.odd === 1.8), l);
  }
});
cas('« nba » en minuscules / espaces : reconnu comme NBA', () => {
  const r = bot.extraireMarchesBasket(odds, DATE, infos('  nba '), null);
  assert.ok(totaux(r).includes(1.7));
});

console.log(`\n${ok} cas OK`);
