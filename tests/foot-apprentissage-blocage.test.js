/* 17/12 (James : « apprentissage à modifier ») — blocage appris des paliers 1 et 2 (foot).
   Un type x tranche de cote avec >= 30 résultats (90 jours) qui gagne au moins 8 points de moins que ses cotes
   n'est plus proposé ; il revient tout seul s'il se reprend ; filet : jamais moins de 8 matchs après blocage.
   Utilise les VRAIES fonctions du bot, données fictives. */
const assert = require('assert');
const bot = require('../netlify/functions/bot-generate-tickets-background.js');

let ok = 0;
const cas = (nom, f) => { f(); ok++; console.log('OK   ' + nom); };

// n résultats d'un type à une cote, g gagnés.
const serie = (market, pick, odd, n, g) => Array.from({ length: n }, (_, i) => ({ market, pick, odd, result: i < g ? 'won' : 'lost' }));
const VEXT = ['mk_1x2', 'Victoire : Away', 1.80];       // annoncé 55,6 %
const DC = ['mk_double_chance', 'Double chance : 1X', 1.25]; // annoncé 80 %
// 21/12 : la victoire extérieure au-dessus de 1,40 est maintenant TOUJOURS retirée des paliers 1 et 2 (estExclueDesPaliers) :
// les cas de pool ci-dessous utilisent donc une victoire à DOMICILE pour tester le blocage appris lui-même.
const VDOM = ['mk_1x2', 'Victoire : Home', 1.80];

cas('bloqué : 30 résultats, 40 % réels pour 55,6 % annoncés', () => {
  const g = bot.calculerGardesFicheDuJour(serie(...VEXT, 30, 12));
  const k = Object.keys(g)[0];
  assert.strictEqual(g[k].bloque, true, JSON.stringify(g[k]));
});
cas('pas bloqué : moins de 30 résultats, même très mauvais', () => {
  const g = bot.calculerGardesFicheDuJour(serie(...VEXT, 29, 5));
  assert.strictEqual(Object.values(g)[0].bloque, false);
});
cas('pas bloqué : seulement 7 points sous la cote (73 % pour 80 %)', () => {
  const g = bot.calculerGardesFicheDuJour(serie(...DC, 100, 73));
  assert.strictEqual(Object.values(g)[0].bloque, false);
});
cas('bloqué : 8 points sous la cote ou plus (72 % pour 80 %)', () => {
  const g = bot.calculerGardesFicheDuJour(serie(...DC, 100, 72));
  assert.strictEqual(Object.values(g)[0].bloque, true);
});
cas('revient tout seul : le même type redevenu bon n\'est plus bloqué', () => {
  const g = bot.calculerGardesFicheDuJour(serie(...VEXT, 30, 12).concat(serie(...VEXT, 30, 22)));
  assert.strictEqual(Object.values(g)[0].bloque, false);
});

// Pool fictif : 10 matchs, chacun avec une double chance et une victoire à domicile à 1,80.
const pool = n => Array.from({ length: n }, (_, i) => [
  { fixtureId: i + 1, market: 'mk_double_chance', pick: 'Double chance : 1X', odd: 1.25 },
  { fixtureId: i + 1, market: 'mk_1x2', pick: 'Victoire : Home', odd: 1.80 }]).flat();
const gardesBloque = bot.calculerGardesFicheDuJour(serie(...VDOM, 30, 12));

cas('pool des paliers : les victoires bloquées sont retirées, le reste garde', () => {
  const p = bot.poolAvecGardesPaliers(pool(10), gardesBloque);
  assert.strictEqual(p.filter(b => b.market === 'mk_1x2').length, 0);
  assert.strictEqual(p.filter(b => b.market === 'mk_double_chance').length, 10);
});
cas('filet : si le blocage laisse moins de 8 matchs, rien n\'est retiré ce jour-là', () => {
  const pauvre = pool(10).filter(b => b.fixtureId <= 7 || b.market === 'mk_1x2');   // matchs 8-10 : victoire seulement
  const p = bot.poolAvecGardesPaliers(pauvre, gardesBloque);
  assert.strictEqual(p.length, pauvre.length);
});
cas('sans apprentissage lisible : pool inchangé', () => {
  assert.strictEqual(bot.poolAvecGardesPaliers(pool(10), null).length, 20);
});
cas('21/12 (test de 30 jours) : buts extérieur et victoire extérieure > 1,40 retirés des paliers 1 et 2, même sans apprentissage', () => {
  const p = bot.poolAvecGardesPaliers([
    { fixtureId: 1, market: 'mk_total_exterieur', pick: 'Extérieur : Plus de 0.5 buts', odd: 1.25 },
    { fixtureId: 2, market: 'mk_total_exterieur', pick: 'Extérieur : Moins de 1.5 buts', odd: 1.28 },
    { fixtureId: 3, market: 'mk_1x2', pick: 'Victoire : Away', odd: 1.41 },
    { fixtureId: 4, market: 'mk_1x2', pick: 'Victoire : Away', odd: 1.40 },
    { fixtureId: 5, market: 'mk_double_chance', pick: 'Double chance : X2', odd: 1.30 },
    { fixtureId: 6, market: 'mk_total_domicile', pick: 'Domicile : Plus de 0.5 buts', odd: 1.22 }], null);
  assert.deepStrictEqual(p.map(b => b.fixtureId), [4, 5, 6]);
});
cas('21/12 : estExclueDesPaliers ne touche ni la victoire à domicile ni la double chance X2', () => {
  assert.strictEqual(bot.estExclueDesPaliers({ market: 'mk_1x2', pick: 'Victoire : Home', odd: 2.10 }), false);
  assert.strictEqual(bot.estExclueDesPaliers({ market: 'mk_double_chance', pick: 'Double chance : X2', odd: 1.60 }), false);
  assert.strictEqual(bot.estExclueDesPaliers({ market: 'mk_1x2', pick: 'Victoire : Away', odd: 1.95 }), true);
});
cas('palier 1 : 3 matchs au maximum', () => assert.strictEqual(bot.MAX_MATCHS_PALIER1, 3));

console.log(`\n${ok} cas OK`);
