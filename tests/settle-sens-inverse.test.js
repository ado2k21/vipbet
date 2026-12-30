'use strict';
/* 28/12 (leçon Al-Nassr — Al-Ahli du 23/12) : le fournisseur inverse domicile/extérieur APRÈS la publication.
   Le règlement lit le score dans le sens du libellé de la fiche (noms des équipes), jamais d'après le seul côté. */
process.env.SUPABASE_URL = 'https://base-fictive.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive';
const assert = require('assert');
const I = require('../netlify/functions/bot-settle-results.js')._interne;
let n = 0; const cas = (nom, f) => { f(); n++; console.log('OK   ' + nom); };
const leg = (label, market, pick) => ({ id: 'leg-fictif', match_label: label, market, pick });
cas('Al-Nassr — Al-Ahli · X1, fournisseur inversé après coup (Al-Ahli 1-3 Al-Nassr) -> GAGNÉ', () => {
  const l = leg('Al-Nassr — Al-Ahli', 'mk_double_chance', 'Double chance : X1');
  const info = { golHome: 1, golAway: 3, nomHome: 'Al-Ahli Jeddah', nomAway: 'Al-Nassr' };
  const [h, a] = I.scoreDansLeSensDeLaFiche(l, info, 'golHome', 'golAway');
  assert.deepStrictEqual([h, a], [3, 1]);
  assert.strictEqual(I.evaluerLeg(l, h, a), 'won');
  assert.strictEqual(I.evaluerLeg(l, info.golHome, info.golAway), 'lost');   // l'ancien calcul : perdu à tort
});
cas('même sens (cas normal) -> score inchangé', () => {
  const info = { golHome: 2, golAway: 0, nomHome: 'Chelsea', nomAway: 'Liverpool' };
  assert.deepStrictEqual(I.scoreDansLeSensDeLaFiche(leg('Chelsea — Liverpool'), info, 'golHome', 'golAway'), [2, 0]);
});
cas('noms absents (BSD, ancien cache) ou libellé sans noms -> score inchangé', () => {
  assert.deepStrictEqual(I.scoreDansLeSensDeLaFiche(leg('Chelsea — Liverpool'), { golHome: 2, golAway: 0 }, 'golHome', 'golAway'), [2, 0]);
  assert.deepStrictEqual(I.scoreDansLeSensDeLaFiche({ id: 'x' }, { golHome: 2, golAway: 0, nomHome: 'A', nomAway: 'B' }, 'golHome', 'golAway'), [2, 0]);
});
cas('équipes différentes (douteux) -> score inchangé', () => {
  const info = { golHome: 2, golAway: 0, nomHome: 'Manchester City', nomAway: 'Arsenal' };
  assert.deepStrictEqual(I.scoreDansLeSensDeLaFiche(leg('Manchester United — Everton'), info, 'golHome', 'golAway'), [2, 0]);
});
cas('basket : points d\'une équipe remis dans le sens de la fiche', () => {
  const l = leg('Boston Celtics — Miami Heat', 'mk_basket_1x2', 'Victoire : Home');
  const info = { ptsHome: 99, ptsAway: 110, nomHome: 'Miami Heat', nomAway: 'Boston Celtics' };
  const [h, a] = I.scoreDansLeSensDeLaFiche(l, info, 'ptsHome', 'ptsAway');
  assert.strictEqual(I.evaluerLegBasket(l, h, a), 'won');
});
console.log(n + ' cas OK');
