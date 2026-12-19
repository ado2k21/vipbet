// 19/12 (James) : nombre maximum de victoires de la grosse cote appris sur les résultats réels.
const assert = require('assert');
const bot = require('../netlify/functions/bot-generate-tickets-background.js');
let ok = 0;
const cas = (nom, f) => { f(); ok++; console.log('OK  ' + nom); };
// une fiche = ses pronostics (v victoires + autres)
let id = 0;
const fiche = (v, gagne, opts = {}) => { id++; const t = { code: opts.code || `BOT-2026-12-0${id % 9}-FOOT-R2`, status: gagne ? 'won' : 'lost', total_odd: opts.cote || 20 };
  return Array.from({ length: v }, () => ({ ticket_id: id, market: 'mk_1x2', tickets: t })).concat([{ ticket_id: id, market: 'mk_total_buts', tickets: t }]); };
const lot = (n, v, gagnes) => Array.from({ length: n }, (_, i) => fiche(v, i < gagnes)).flat();

cas('2 victoires qui perdent (0/24) contre 0/9 : limite à 1 (cas réel du 19/12)', () => {
  const r = bot.calculerVictoiresGrosse(lot(24, 2, 0).concat(lot(9, 1, 0)));
  assert.deepStrictEqual([r.n2, r.g2, r.n1, r.g1, r.limite], [24, 0, 9, 0, true]);
});
cas('moins de 10 fiches à 2 victoires : pas assez de résultats, tirage d\'avant', () => {
  assert.strictEqual(bot.calculerVictoiresGrosse(lot(9, 2, 0).concat(lot(9, 1, 3))).limite, false);
});
cas('2 victoires qui gagnent mieux : pas de limite (revient tout seul)', () => {
  assert.strictEqual(bot.calculerVictoiresGrosse(lot(12, 2, 3).concat(lot(10, 1, 1))).limite, false);
});
cas('2 victoires qui gagnent moins bien : limite', () => {
  assert.strictEqual(bot.calculerVictoiresGrosse(lot(12, 2, 1).concat(lot(10, 1, 2))).limite, true);
});
cas('palier 2 (cote < 16) et autres codes ignorés', () => {
  const autres = Array.from({ length: 15 }, () => fiche(2, false, { cote: 8 })).flat()
    .concat(Array.from({ length: 15 }, () => fiche(2, false, { code: 'BOT-2026-12-01-FOOT-R1-P2' })).flat());
  const r = bot.calculerVictoiresGrosse(autres);
  assert.deepStrictEqual([r.n1, r.n2, r.limite], [0, 0, false]);
});
cas('aucune donnée : pas de limite', () => {
  assert.strictEqual(bot.calculerVictoiresGrosse([]).limite, false);
});
console.log(`\n${ok} cas OK`);
