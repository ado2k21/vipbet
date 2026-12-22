/* 22/12 (James / Muse) : nouvelle version du bot basket (lib/basket-v2.js). Valeurs fictives. */
const assert = require('assert');
const v2 = require('../netlify/functions/lib/basket-v2.js');
const bot = require('../netlify/functions/bot-generate-tickets-basket-background.js');
let n = 0;
const cas = (nom, f) => { f(); n++; console.log('OK   ' + nom); };

let id = 0;
const S = (o) => Object.assign({ gameId: ++id, league: 'NBA', market: 'mk_basket_1x2', pick: 'Victoire : Home' }, o);
const chance = b => (1 / b.odd) * 0.95;
const R = v2.raisonRefusV2;

cas('cote d\'un pronostic : 1,20 à 1,75', () => {
  assert.ok(R(S({ odd: 1.19 }))); assert.strictEqual(R(S({ odd: 1.20 })), null);
  assert.strictEqual(R(S({ odd: 1.75 })), null); assert.ok(R(S({ odd: 1.76 })));
  assert.ok(R(S({ odd: 1.80 })), 'victoire 1,80 interdite');
});
cas('hors NBA : victoire 1,65 au plus', () => {
  assert.strictEqual(R(S({ league: 'Euroleague', odd: 1.65 })), null);
  assert.ok(R(S({ league: 'Euroleague', odd: 1.66 })));
});
cas('hors NBA : total « Moins de » interdit, « Plus de » 1,60 au plus', () => {
  assert.ok(R(S({ league: 'ACB', market: 'mk_basket_total', pick: 'Moins de 160.5 points', odd: 1.30 })));
  assert.strictEqual(R(S({ league: 'ACB', market: 'mk_basket_total', pick: 'Plus de 150.5 points', odd: 1.60 })), null);
  assert.ok(R(S({ league: 'ACB', market: 'mk_basket_total', pick: 'Plus de 150.5 points', odd: 1.61 })));
});
cas('NBA : totaux Plus et Moins 1,65 au plus, à au moins 6 points de la projection', () => {
  const t = (o) => S(Object.assign({ market: 'mk_basket_total', pick: 'Moins de 230.5 points', odd: 1.60, projectionEcart: 6 }, o));
  assert.strictEqual(R(t({})), null);
  assert.strictEqual(R(t({ pick: 'Plus de 210.5 points' })), null);
  assert.ok(R(t({ odd: 1.66 }))); assert.ok(R(t({ projectionEcart: 5.9 }))); assert.ok(R(t({ projectionEcart: null })));
});
cas('points d\'une équipe : 1,65 NBA / 1,60 hors NBA, à au moins 5 points', () => {
  const e = (o) => S(Object.assign({ market: 'mk_basket_total_domicile', pick: 'Domicile : Plus de 110.5 points', odd: 1.65, projectionEcart: 5 }, o));
  assert.strictEqual(R(e({})), null);
  assert.ok(R(e({ odd: 1.66 }))); assert.ok(R(e({ projectionEcart: 4.9 })));
  assert.ok(R(e({ league: 'BBL' }))); assert.strictEqual(R(e({ league: 'BBL', odd: 1.60 })), null);
});

cas('préférence 3 matchs, cote 2,5 à 10, au plus 1 pronostic entre 1,60 et 1,75', () => {
  const pool = [1.30, 1.35, 1.40, 1.45, 1.62, 1.70, 1.25].map(o => S({ odd: o }));
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.niveau, 0); assert.strictEqual(r.fiche.selections.length, 3);
  assert.ok(r.fiche.coteTotale >= 2.5 && r.fiche.coteTotale <= 10, r.fiche.coteTotale);
  assert.ok(r.fiche.selections.filter(b => b.odd >= 1.6).length <= 1);
});
cas('cotes basses : le bot ajoute des matchs (4 à 6) pour atteindre 2,5', () => {
  const pool = [1.20, 1.22, 1.25, 1.28, 1.30, 1.21].map(o => S({ odd: o }));
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.niveau, 0); assert.ok(r.fiche.selections.length >= 4, r.fiche.selections.length);
  assert.ok(r.fiche.coteTotale >= 2.5);
});
cas('hors NBA : au plus 3 matchs quand la NBA joue', () => {
  const pool = [S({ odd: 1.30 }), ...[1.25, 1.22, 1.28, 1.24, 1.26].map(o => S({ league: 'ACB', odd: o }))];
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.ok(r.fiche.selections.filter(b => b.league !== 'NBA').length <= 3);
});
cas('jour sans NBA : toujours 3 matchs hors NBA au maximum, mêmes interdits', () => {
  const pool = [1.25, 1.22, 1.28, 1.24, 1.26, 1.30].map(o => S({ league: 'ACB', odd: o }))
    .concat([S({ league: 'ACB', market: 'mk_basket_total', pick: 'Moins de 150.5 points', odd: 1.40 })]);
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.jourSansNBA, true);
  assert.ok(r.fiche.selections.length >= 2 && r.fiche.selections.length <= 3, 'jamais plus de 3 hors NBA');
  assert.ok(!r.fiche.selections.some(b => /Moins/.test(b.pick)), 'jamais de « Moins de » hors NBA');
});
cas('secours 1 : cote 2,0 à 2,5 quand 2,5 est impossible', () => {
  const pool = [1.45, 1.50].map(o => S({ odd: o }));
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.niveau, 1); assert.ok(r.fiche.coteTotale >= 2 && r.fiche.coteTotale < 2.5);
});
cas('secours 2 : 2 pronostics entre 1,60 et 1,75 seulement si nécessaire', () => {
  const pool = [1.62, 1.70].map(o => S({ odd: o }));
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.niveau, 2); assert.strictEqual(r.fiche.selections.length, 2);
});
cas('dernier recours : 2 matchs les plus sûrs, cote 1,80 au moins, victoire / points d\'une équipe', () => {
  const pool = [S({ odd: 1.30 }), S({ odd: 1.40 })];
  const r = v2.construireFicheBasketV2(pool, chance);
  assert.strictEqual(r.niveau, 3); assert.strictEqual(r.fiche.selections.length, 2);
  assert.ok(r.fiche.coteTotale >= 1.8);
  const t = v2.construireFicheBasketV2([S({ odd: 1.30 }), S({ market: 'mk_basket_total', pick: 'Plus de 210.5 points', odd: 1.45, projectionEcart: 7 })], chance);
  assert.strictEqual(t.fiche, null, 'total de points refusé au dernier recours');
  assert.strictEqual(v2.construireFicheBasketV2([S({ odd: 1.25 }), S({ odd: 1.30 })], chance).fiche, null, 'cote 1,63 : sous 1,80');
});
cas('jamais de fiche avec un seul match, ni avec des pronostics interdits', () => {
  assert.strictEqual(v2.construireFicheBasketV2([S({ odd: 1.5 })], chance).fiche, null);
  const r = v2.construireFicheBasketV2([S({ odd: 2.1 }), S({ odd: 1.9 })], chance);
  assert.strictEqual(r.fiche, null); assert.ok(Object.keys(r.refus).length);
});
cas('un seul pronostic par match ; au plus 2 à la même cote', () => {
  const g = ++id;
  const pool = [S({ gameId: g, odd: 1.40 }), S({ gameId: g, odd: 1.45, pick: 'Victoire : Away' })]
    .concat([1.40, 1.40, 1.40, 1.40].map(o => S({ odd: o })));
  const r = v2.construireFicheBasketV2(pool, chance);
  const ids = r.fiche.selections.map(b => b.gameId);
  assert.strictEqual(new Set(ids).size, ids.length);
  assert.ok(r.fiche.selections.filter(b => b.odd === 1.40).length <= 2);
});
cas('le bot utilise bien la nouvelle version', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../netlify/functions/bot-generate-tickets-basket-background.js'), 'utf8');
  assert.ok(/const BASKET_VERSION_2212 = true;/.test(src));
  assert.ok(/basketV2\.construireFicheBasketV2\(avecNBAv2\(poolRenforce\)/.test(src));
  assert.ok(bot.handler);
});
console.log(`\nbasket-v2 : ${n} cas OK`);
