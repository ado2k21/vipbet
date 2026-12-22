'use strict';
/* 10/12 : mode DEUX PALIERS (retour demandé par James) vérifié de bout en bout ; les règles du palier 1/2 réuni (éteint,
   code gardé) restent testées par leurs cas unitaires.
   03/12 (James : « une seule fiche du jour remplace les paliers 1 et 2, cote 2-15 au hasard, nombre de
   matchs au hasard mais raisonnable ; la grosse cote n'est jamais supprimée, choisit son nombre de matchs par la meilleure chance, et vise au moins
   la moitié de sa cote tirée (choix B) ; jour pauvre, score exact et basket inchangés ») — test du bot foot.
   1. bornes du nombre de matchs : jamais une cote 3 en 6 matchs, jamais une cote 14 en 2 matchs ;
   2. de bout en bout, sur 30 jours fictifs (matchs, équipes et cotes inventés, aucun appel réseau,
      aucune écriture) : jour riche -> fiche du jour (2 à 15, dans les bornes) + grosse cote (>= 16) ;
      jour pauvre -> une seule fiche.
   Lancer : node tests/fiche-du-jour.test.js */
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const BOT = path.join(__dirname, '..', 'netlify', 'functions', 'bot-generate-tickets-background.js');

// ---------------------------------------------------------------------------------------------
// Mode « un jour simulé » : le test se relance lui-même dans un processus séparé par jour
// (le bot garde un état de module : un processus neuf par jour, comme un vrai lancement).
// ---------------------------------------------------------------------------------------------
if (process.argv[2] === '--jour') { simulerUnJour(process.argv[3], Number(process.argv[4]), process.argv[5]); return; }

let ok = 0;
function cas(nom, f) { f(); ok++; console.log('OK  ', nom); }
const bot = require(BOT);

cas('bornes : nombre de matchs toujours raisonnable pour la cote', () => {
  const b = bot.bornesMatchsFicheDuJour;
  assert.deepStrictEqual(b(2), [2, 2]);
  assert.deepStrictEqual(b(3), [2, 4]);
  assert.deepStrictEqual(b(6), [3, 6]);
  assert.deepStrictEqual(b(10), [4, 6]);
  assert.deepStrictEqual(b(14), [5, 6]);
  assert.deepStrictEqual(b(15), [5, 6]);
  for (let c = 2; c <= 15.001; c += 0.01) {
    const [a, z] = b(c);
    assert.ok(a >= 2 && z <= 6 && a <= z, `bornes ${c}`);
    if (c <= 4) assert.ok(z <= 4, `cote ${c} : 4 matchs max`);
    // cote moyenne par match entre 1,30 et 1,90 (petite tolérance d'arrondi)
    assert.ok(Math.pow(c, 1 / a) <= 1.9 + 1e-6 || a === z, `cote ${c} en ${a} matchs : trop risqué`);
    assert.ok(Math.pow(c, 1 / z) >= 1.3 - 1e-6 || a === z, `cote ${c} en ${z} matchs : trop de petits matchs`);
  }
  assert.ok(b(3)[1] < 6, 'jamais une cote 3 en 6 matchs');
  assert.ok(b(14)[0] > 2, 'jamais une cote 14 en 2 matchs');
});

function lancerJour(jour, nbMatchs, fichierReel) {
  const r = spawnSync(process.execPath, [__filename, '--jour', jour, String(nbMatchs)].concat(fichierReel ? [fichierReel] : []), { encoding: 'utf8', timeout: 120000 });
  assert.strictEqual(r.status, 0, `jour ${jour} : ${r.stderr}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// 05/12 (James : « on annule les modifs de la fiche du jour ; palier 1/2 réuni en une seule fiche, même configuration,
// petites améliorations : cote 2 en 2-3 matchs, jamais trop de matchs pour la cote, effort vers 15 les jours riches,
// apprentissage des pronostics qui échouent ») — palier 1/2 réuni.
function verifierPalier12(r, jour) {
  const normales = r.fiches.filter(f => !/EXACT/.test(f.code));
  const p12 = normales.find(f => f.cote <= 15.99), grosse = normales.find(f => f !== p12);
  assert.ok(p12, `${jour} : une fiche palier 1/2 réuni, vu ${normales.map(f => f.code + ' ' + f.cote)}`);
  assert.ok(p12.cote >= 2 && p12.cote <= 15.75, `${jour} : cote ${p12.cote} entre 2 et 15`);
  assert.ok(p12.legs >= 2 && p12.legs <= 8, `${jour} : ${p12.legs} matchs (2 à 8)`);
  const secours = (r.styles || []).some(x => /secours/.test(x) && /Palier 1\/2/.test(x));
  // Nombre de matchs raisonnable pour la cote (cote 2 : 2-3 ; 3-6 : 3-4 ; 6-9 : 4-5 ; 9-12 : 5-6 ; 12-15 : 5-7).
  if (!secours) {
    const [, z] = bot.bornesMatchsPalier12(p12.cote), [a0, z0] = r.palier12.bornes;
    assert.ok(p12.legs <= z && p12.legs >= a0 && p12.legs <= z0, `${jour} : cote ${p12.cote} en ${p12.legs} matchs (visée ${r.palier12.vise}, bornes ${a0}-${z0})`);
  }
  // 05/12 : BTTS + victoire dans la même fiche seulement s'il n'y avait aucune autre fiche possible.
  const permis = (r.styles || []).some(x => /aucune autre fiche/.test(x));
  if (!permis) assert.ok(!(p12.types.includes('btts') && p12.types.includes('1x2')), `${jour} : combinaison BTTS + victoire ${p12.types}`);
  const parCote = {}; let suite = 0, prec = null;
  p12.odds.forEach(o => { const c = Math.round(o * 100); parCote[c] = (parCote[c] || 0) + 1; suite = c === prec ? suite + 1 : 1; prec = c;
    assert.ok(parCote[c] <= 2 && suite <= 2, `${jour} : cote répétée ${p12.odds}`); });
  if (grosse) assert.strictEqual(p12.fids.filter(x => grosse.fids.includes(x)).length, 0, `${jour} : un match n'est jamais dans les deux fiches`);
  // 05/12 : « Plus de 2.5 » 1,30-1,94 : palier 1/2 réuni (un seul par fiche) et grosse cote ; ailleurs comme avant (1,95-2,40).
  // Victoire 1,30-1,54 : palier 1/2 réuni seulement.
  assert.ok(p12.p25.length <= 1, `${jour} : ${p12.p25.length} « Plus de 2.5 » dans la fiche`);
  assert.ok(p12.vict.length <= 1, `${jour} : ${p12.vict.length} victoires dans la fiche palier 1/2 (une seule)`);
  const mh = r.cibles && r.cibles.palier12Reuni && r.cibles.palier12Reuni.maxHauts;
  const mvg = r.cibles && r.cibles.maxVictoiresGrosse;
  if (grosse && mvg) assert.ok(grosse.vict.length <= mvg, `${jour} : ${grosse.vict.length} victoires dans la grosse cote pour ${mvg} permises ce jour`);
  if (mh && !secours) assert.ok(p12.hauts <= mh, `${jour} : ${p12.hauts} paris hauts pour ${mh} permis ce jour`);
  if (!secours) p12.surs.forEach(o => assert.ok(o.plafond == null || o.odd <= o.plafond + 1e-9, `${jour} : pari sûr ${o.pick} à ${o.odd} au-dessus de l'ancienne zone (${o.plafond})`));
  r.fiches.filter(f => f !== p12 && f !== grosse).forEach(f => f.p25.forEach(o => assert.ok(o >= 1.95, `${jour} : « Plus de 2.5 » à ${o} hors palier 1/2 (${f.code})`)));
  r.fiches.filter(f => f !== p12).forEach(f => f.vict.forEach(o => assert.ok(o >= 1.55, `${jour} : victoire à ${o} hors palier 1/2 (${f.code})`)));
  return { p12, grosse, secours };
}

// 10/12 (James : « on revient aux deux paliers comme avant, avec seulement la correction du petit bug qui faisait qu'il
// n'atteignait jamais le max » ; garde-fous des victoires gardés) — deux paliers + grosse cote actuelle.
function verifierDeuxPaliers(r, jour, opts) {
  const normales = r.fiches.filter(f => !/EXACT/.test(f.code));
  // La grosse cote est la fiche retenue par le palier 3 (elle peut rester sous 16 un jour pauvre en cotes : filet).
  const ret3 = r.palier3 && r.palier3.retenue;
  const grosse = ret3 ? normales.slice().reverse().find(f => Math.abs(f.cote - ret3.cote) < 0.011 && f.legs === ret3.matchs) : normales.find(f => f.cote > 15.99);
  const petites = normales.filter(f => f !== grosse);
  assert.ok(r.cibles && r.cibles.deuxPaliers, `${jour} : mode deux paliers`);
  assert.strictEqual(r.palier12, null, `${jour} : palier 1/2 réuni éteint`);
  assert.ok(petites.length >= 1 && petites.length <= 2, `${jour} : 1 ou 2 fiches paliers 1/2, vu ${normales.map(f => f.code + ' ' + f.cote)}`);
  petites.forEach(f => assert.ok(f.cote >= 2 && f.cote <= 15.75 && f.legs >= 2, `${jour} : ${f.code} cote ${f.cote} en ${f.legs} matchs`));
  // 17/12 (James : « palier 1 avec 4/5 matchs je trouve mal ») : le palier 1 (code -FOOT-R1) n'a jamais plus de 3 matchs.
  petites.filter(f => /-FOOT-R1$/.test(f.code)).forEach(f => assert.ok(f.legs <= bot.MAX_MATCHS_PALIER1, `${jour} : palier 1 en ${f.legs} matchs`));
  // 19/12 : palier 1 varié — jamais deux fois la même famille de pronostic dans la fiche.
  petites.filter(f => /-FOOT-R1$/.test(f.code)).forEach(f => { const fam = f.surs.map(x => bot.famillePronostic(x));
    assert.strictEqual(new Set(fam).size, fam.length, `${jour} : palier 1 avec deux fois la même famille ${fam}`); });
  // 19/12 : palier 1 — jamais deux pronostics hauts (ex. BTTS + victoire).
  petites.filter(f => /-FOOT-R1$/.test(f.code)).forEach(f => assert.ok(f.hauts <= 1, `${jour} : palier 1 avec ${f.hauts} pronostics hauts`));
  // 19/12 : palier 1 — un pronostic haut (BTTS, victoire, plus de 2,5…) ne dépasse jamais 1,65.
  petites.filter(f => /-FOOT-R1$/.test(f.code)).forEach(f => f.surs.forEach((x, i) => { if (bot.estHautParNature(Object.assign({ market: ({ '1x2': 'mk_1x2', btts: 'mk_btts', Plus: 'mk_total_buts', Moins: 'mk_total_buts' })[f.types[i]] || f.types[i] }, x)))
    assert.ok(x.odd <= 1.65 + 1e-9, `${jour} : palier 1, ${x.pick} à ${x.odd} (> 1,65)`); }));
  // 19/12 : palier 2 — jamais deux victoires.
  petites.filter(f => /-FOOT-(R1-P2|R2)$/.test(f.code)).forEach(f => assert.ok(f.vict.length <= 1, `${jour} : palier 2 avec ${f.vict.length} victoires`));
  // 20/12 : palier 2 — au plus 2 pronostics hauts (victoire, BTTS, plus/moins de 2,5), sauf filet signalé.
  if (!r.filetHauts2) petites.filter(f => /-FOOT-(R1-P2|R2)$/.test(f.code)).forEach(f => assert.ok(f.hauts <= 2, `${jour} : palier 2 avec ${f.hauts} pronostics hauts (${f.types})`));
  // 21/12 (règles de Muse) : paliers 1 et 2 — chaque pronostic à 2,00 au plus (victoire 2,20) ; palier 2 en 4 matchs au moins.
  petites.forEach(f => f.surs.forEach((x, i) => assert.ok(x.odd <= (f.types[i] === '1x2' ? 2.20 : 2.00) + 1e-9, `${jour} : ${f.code}, ${x.pick} à ${x.odd}`)));
  petites.filter(f => /-FOOT-(R1-P2|R2)$/.test(f.code)).forEach(f => assert.ok(f.legs >= 4, `${jour} : palier 2 en ${f.legs} matchs`));
  // 21/12 (test de 30 jours, version B) : paliers 1 et 2 — aucun « buts extérieur », aucune victoire extérieure au-dessus de 1,40.
  petites.forEach(f => f.surs.forEach((x, i) => { assert.ok(!/^Extérieur :/.test(x.pick), `${jour} : ${f.code}, ${x.pick} (buts extérieur)`);
    assert.ok(!(/Victoire : Away/.test(x.pick) && x.odd > 1.40 + 1e-9), `${jour} : ${f.code}, ${x.pick} à ${x.odd}`); }));
  // 21/12 : palier 2 en style classique seulement.
  const st2b = (r.styles || []).find(s => /^Palier 2/.test(s));
  // Filet gardé : si aucune fiche classique n'est possible, la version variée est prise (« varie (secours) ») -> jamais un jour sans fiche.
  if (st2b) assert.ok(/: (classique|varie \(secours\))/.test(st2b), `${jour} : palier 2 en style ${st2b}`);
  // 19/12 : palier 1 en 3 matchs — que des pronostics sûrs (aucun haut : victoire, BTTS, plus/moins de 2,5).
  petites.filter(f => /-FOOT-R1$/.test(f.code) && f.legs >= 3).forEach(f => assert.strictEqual(f.hauts, 0, `${jour} : palier 1 en 3 matchs avec ${f.types}`));
  // Un match n'est jamais dans deux fiches normales.
  const vus = new Set(); normales.forEach(f => f.fids.forEach(x => { assert.ok(!vus.has(x), `${jour} : match ${x} dans deux fiches`); vus.add(x); }));
  // Pool d'avant pour les paliers 1/2 : « Plus de 2.5 » 1,95+ et victoires 1,55+ seulement (les 1,30-1,94 restent à la grosse cote).
  petites.forEach(f => { f.p25.forEach(o => assert.ok(o >= 1.95, `${jour} : « Plus de 2.5 » à ${o} dans ${f.code}`));
    f.vict.forEach(o => assert.ok(o >= 1.55, `${jour} : victoire à ${o} dans ${f.code}`)); });
  const mvg = r.cibles && r.cibles.maxVictoiresGrosse;
  if (grosse && mvg) assert.ok(grosse.vict.length <= mvg, `${jour} : ${grosse.vict.length} victoires dans la grosse cote pour ${mvg} permises`);
  // Correctif du 10/12 : en style classique, le palier 2 atteint la cote tirée (sinon repli signalé, cote 4+).
  const st2 = (r.styles || []).find(x => /^Palier 2 /.test(x)) || '';
  const p2 = petites.find(f => f.cote > 4.2);
  const repli2 = (r.classiqueRepli || []).some(x => /^Palier 2 /.test(x));
  // 14/12 (#9, choix A de James) : un vrai jour peut manquer de paris assez hauts depuis les plafonds des « Moins de »
  // (1,45) et « Plus de 1.5 » (1,60) du match entier -> le palier 2 peut rester sous sa cote visée (jamais sous 4).
  if (p2 && /: classique$/.test(st2) && !repli2) {
    if (opts && opts.sousViseePermis) assert.ok(p2.cote >= 4, `${jour} : palier 2 classique à ${p2.cote}`);
    else assert.ok(p2.cote >= r.cibles.palier2 - 0.01, `${jour} : palier 2 classique à ${p2.cote} pour ${r.cibles.palier2} visé`);
  }
  return { petites, grosse, p2, st2, repli2 };
}

cas('30 jours riches fictifs : deux paliers (comme avant) + grosse cote ; le palier 2 classique vise sa cote', () => {
  let deux = 0, classiquesAtteints = 0, replis = 0; const cotes2 = [];
  for (let i = 0; i < 30; i++) {
    const jour = '2027-01-' + String(1 + i).padStart(2, '0');
    const r = lancerJour(jour, 24);
    assert.strictEqual(r.ficheDuJour, null, `${jour} : la fiche du jour est éteinte`);
    // 21/12 (test de 30 jours, version B) : palier 2 classique TOUS les jours, sans buts extérieur ni victoire extérieure
    // > 1,40, au plus 2 risqués : il peut rester sous la cote tirée (jamais sous 4), comme sur les vrais jours (14/12).
    const v = verifierDeuxPaliers(r, jour, { sousViseePermis: true });
    // Matchs inventés aux cotes très serrées (beaucoup de 1,30) : la grosse cote n'y passe pas toujours 16 (vérifiée sur le vrai jour).
    if (v.grosse) assert.ok(v.grosse.legs >= 2 && v.grosse.legs <= 12, `${jour} : grosse cote en ${v.grosse.legs} matchs`);
    if (v.petites.length === 2) deux++;
    if (v.p2) cotes2.push(v.p2.cote);
    if (v.p2 && /: classique$/.test(v.st2) && !v.repli2) classiquesAtteints++;
    if (v.repli2) replis++;
  }
  console.log('      jours à deux fiches :', deux, '/ 30 | palier 2 :', cotes2.length ? 'min ' + Math.min(...cotes2) + ' max ' + Math.max(...cotes2) : '-', '| classique à la cote tirée :', classiquesAtteints, '| replis :', replis);
  assert.ok(deux >= 1, `deux fiches certains jours riches fictifs (${deux}/30)`);
});

cas('vrai jour enregistré (02/12, cotes publiques) : deux paliers + grosse cote >= 16', () => {
  const r = lancerJour('2026-12-02', 0, path.join(__dirname, 'donnees', 'foot-2026-12-02.txt'));
  const { petites, grosse } = verifierDeuxPaliers(r, '2026-12-02', { sousViseePermis: true });
  assert.strictEqual(petites.length, 2, `2 fiches paliers 1/2, vu ${petites.map(f => f.code + ' ' + f.cote)}`);
  assert.ok(grosse && grosse.cote >= 16 && grosse.legs <= 12, `grosse cote ${grosse && grosse.cote}`);
  console.log(`      palier 1 ${petites[0].cote} (${petites[0].legs} m) | palier 2 ${petites[1].cote} (${petites[1].legs} m, visée ${r.cibles.palier2}, ${(r.styles || [])[1]}) | grosse ${grosse.cote} (${grosse.legs} m)`);
});

cas('« Plus de 2.5 » (05/12) : un seul par fiche dans le palier 1/2, autres fiches inchangées', () => {
  const sel = (id, odd) => ({ fixtureId: id, market: 'mk_total_buts', pick: 'Plus de 2.5 buts', odd, tier: 'PREMIUM', league: 'Ligue fictive ' + id, leagueCountry: 'Pays fictif',
    equipeDomicileId: id * 10, equipeExterieurId: id * 10 + 1, kickoffUtc: '2026-12-05T18:00:00Z', matchTimeHaiti: '15:00', prioritaire: false });
  const plan = { rank: 1, min_total_odd: 1.2, max_total_odd: 15, max_leg_odd: 1.9, includes_exact_score: false };
  const pool = [sel(1, 1.45), sel(2, 1.47)];
  const n = o => bot.construireFiche(pool, plan, Object.assign({ cibleMinOverride: 5, cibleMaxOverride: 15, maxSelectionsOverride: 2 }, o)).selections.length;
  assert.strictEqual(n({}), 2, 'autres fiches : comportement inchangé');
  assert.strictEqual(n({ unPlus25ParFiche: true }), 1, 'palier 1/2 : un seul « Plus de 2.5 »');
});

cas('victoire (05/12) : une seule par fiche dans le palier 1/2, malus extérieur ≥ 1,60, autres fiches inchangées', () => {
  const sel = (id, odd, pick) => ({ fixtureId: id, market: 'mk_1x2', pick, odd, tier: 'SAFE', league: 'Ligue fictive ' + id, leagueCountry: 'Pays fictif',
    equipeDomicileId: id * 10, equipeExterieurId: id * 10 + 1, kickoffUtc: '2026-12-05T18:00:00Z', matchTimeHaiti: '15:00', prioritaire: false });
  const plan = { rank: 1, min_total_odd: 1.2, max_total_odd: 15, max_leg_odd: 2.5, includes_exact_score: false };
  const pool = [sel(1, 1.62, 'Victoire : Home'), sel(2, 1.70, 'Victoire : Away')];
  const n = o => bot.construireFiche(pool, plan, Object.assign({ cibleMinOverride: 5, cibleMaxOverride: 15, maxSelectionsOverride: 2 }, o)).selections.length;
  assert.strictEqual(n({}), 2, 'autres fiches : comportement inchangé');
  assert.strictEqual(n({ unVictoireParFiche: true }), 1, 'palier 1/2 : une seule victoire');
  const r = bot.estVictoireExtRisquee;
  assert.ok(r(sel(3, 1.60, 'Victoire : Away')) && r(sel(3, 1.95, 'Victoire : Away')), 'extérieur 1,60+ : malus');
  assert.ok(!r(sel(3, 1.59, 'Victoire : Away')) && !r(sel(3, 1.80, 'Victoire : Home')), 'extérieur < 1,60 et domicile : pas de malus');
});

cas('choix A (05/12) : paris sûrs aux cotes d\'avant, paris hauts par nature limités par un tirage du jour', () => {
  const pl = bot.plafondSurPalier12, h = bot.estHautParNature;
  const x = (market, pick, odd) => ({ market, pick, odd });
  assert.strictEqual(pl(x('mk_total_buts', 'Plus de 1.5 buts', 1.72)), 1.40, 'Plus 1.5 : 1,40 au plus');
  assert.strictEqual(pl(x('mk_total_buts', 'Moins de 3.5 buts', 1.73)), 1.50, 'Moins 3.5 : 1,50 au plus');
  assert.strictEqual(pl(x('mk_total_buts', 'Moins de 4.5 buts', 1.6)), 1.45);
  assert.strictEqual(pl(x('mk_double_chance', 'Double chance : 12', 1.5)), 1.40);
  [x('mk_1x2', 'Victoire : Home', 2), x('mk_btts', 'Les deux équipes marquent : Oui', 2), x('mk_total_buts', 'Plus de 2.5 buts', 2)]
    .forEach(y => { assert.strictEqual(pl(y), Infinity, y.pick + ' : seuil inchangé'); assert.ok(h(y), y.pick + ' : haut par nature'); });
  assert.ok(!h(x('mk_total_buts', 'Plus de 1.5 buts', 1.3)) && !h(x('mk_double_chance', 'Double chance : 12', 1.3)), 'paris sûrs : pas hauts');
  const sel = (id, market, pick, odd) => ({ fixtureId: id, market, pick, odd, tier: 'SAFE', league: 'Ligue fictive ' + id, leagueCountry: 'Pays fictif',
    equipeDomicileId: id * 10, equipeExterieurId: id * 10 + 1, kickoffUtc: '2026-12-05T18:00:00Z', matchTimeHaiti: '15:00', prioritaire: false });
  const plan = { rank: 1, min_total_odd: 1.2, max_total_odd: 15, max_leg_odd: 2.5, includes_exact_score: false };
  const pool = [sel(1, 'mk_btts', 'Les deux équipes marquent : Oui', 1.6), sel(2, 'mk_total_buts', 'Plus de 2.5 buts', 1.62), sel(3, 'mk_btts', 'Les deux équipes marquent : Oui', 1.65)];
  const n = o => bot.construireFiche(pool, plan, Object.assign({ cibleMinOverride: 10, cibleMaxOverride: 15, maxSelectionsOverride: 3 }, o)).selections.length;
  assert.strictEqual(n({}), 3, 'autres fiches : comportement inchangé');
  [1, 2, 3].forEach(m => assert.strictEqual(n({ maxHautsParFiche: m }), m, `tirage du jour ${m} : au plus ${m} paris hauts`));
  const poolV = [1, 2, 3].map(i => sel(i, 'mk_1x2', 'Victoire : Home', 1.6 + i / 100));
  const nv = o => bot.construireFiche(poolV, plan, Object.assign({ cibleMinOverride: 10, cibleMaxOverride: 15, maxSelectionsOverride: 3 }, o)).selections.length;
  [1, 2].forEach(m => assert.strictEqual(nv({ maxVictoiresParFiche: m }), m, `grosse cote, tirage ${m} : au plus ${m} victoires`));
});

cas('palier 1/2 réuni : bornes du nombre de matchs selon la cote', () => {
  const b = bot.bornesMatchsPalier12;
  assert.deepStrictEqual(b(2), [2, 3], 'cote 2 : 2 ou 3 matchs, jamais 4');
  assert.deepStrictEqual(b(3), [3, 4], 'cote 3-4 : jamais 5 ou 6 matchs');
  assert.deepStrictEqual(b(5.5), [3, 5], 'cote 4-6 : jamais 6 matchs');
  assert.deepStrictEqual(b(6), [4, 6], 'cote 6 : jamais 7 matchs');
  assert.deepStrictEqual(b(10), [5, 7]);
  assert.deepStrictEqual(b(15), [6, 8], 'cote 15 : 8 matchs au maximum (choix A)');
});

cas('garde-fous (04/12) : apprentissage borné, jamais une interdiction, revient tout seul', () => {
  const { calculerGardesFicheDuJour: calc, facteurGardeFdj: fac } = bot;
  const lignes = (pick, market, odd, gagnes, perdus) => Array.from({ length: gagnes + perdus }, (_, i) => ({ market, pick, odd, result: i < gagnes ? 'won' : 'lost' }));
  // Victoire extérieur 1,70 qui perd beaucoup ; BTTS 1,75 qui gagne bien ; « Moins de 3,5 » 1,67 sans historique.
  const g = calc([].concat(lignes('Victoire : Away', 'mk_1x2', 1.70, 5, 25), lignes('Les deux équipes marquent : Oui', 'mk_btts', 1.75, 25, 5),
    lignes('Score exact : 1-0', 'mk_score_exact', 6, 0, 50)));
  const vExt = fac(g, { market: 'mk_1x2', pick: 'Victoire : Away', odd: 1.72 });
  const btts = fac(g, { market: 'mk_btts', pick: 'Les deux équipes marquent : Oui', odd: 1.80 });
  const moins = fac(g, { market: 'mk_total_buts', pick: 'Moins de 3.5 buts', odd: 1.67 });
  assert.ok(vExt < 1 && vExt >= 0.80, `victoire extérieur qui perd : pèse moins, jamais exclue (${vExt})`);
  assert.ok(btts > 1 && btts <= 1.10, `BTTS 1,80 qui gagne : pas pénalisé (${btts})`);
  assert.strictEqual(moins, 1, 'sans historique : neutre');
  // 05/12 : chaque ligne de « Moins » est apprise à part (4.5 ne se mélange pas avec 3.5).
  const g3 = calc(lignes('Moins de 4.5 buts', 'mk_total_buts', 1.50, 5, 25));
  assert.ok(fac(g3, { market: 'mk_total_buts', pick: 'Moins de 4.5 buts', odd: 1.52 }) < 1, 'Moins de 4.5 qui perd : pèse moins');
  assert.strictEqual(fac(g3, { market: 'mk_total_buts', pick: 'Moins de 3.5 buts', odd: 1.52 }), 1, 'Moins de 3.5 : pas touché par les résultats du 4.5');
  const g4 = calc(lignes('Plus de 1.5 buts', 'mk_total_buts', 1.50, 30, 0));
  assert.strictEqual(fac(g4, { market: 'mk_total_buts', pick: 'Plus de 2.5 buts', odd: 1.52 }), 1, 'Plus de 2.5 : ne profite jamais des bons résultats du 1.5');
  assert.ok(!Object.keys(g).some(k => /score_exact/.test(k)), 'le score exact ne compte pas');
  assert.strictEqual(fac(null, { market: 'mk_1x2', pick: 'Victoire : Home', odd: 1.6 }), 1, 'lecture en échec : neutre');
  // Le type se reprend : le facteur remonte tout seul.
  const g2 = calc([].concat(lignes('Victoire : Away', 'mk_1x2', 1.70, 5, 25), lignes('Victoire : Away', 'mk_1x2', 1.70, 40, 0)));
  assert.ok(fac(g2, { market: 'mk_1x2', pick: 'Victoire : Away', odd: 1.7 }) > vExt, 'un type qui se remet à passer revient');
});

cas('bonus victoire 1,55-2,50 (05/12) : domicile seulement dans la fiche du jour, extérieur jamais exclu', () => {
  const mk = (id, pick) => ({ fixture_id: id, market: 'mk_1x2', pick, odd: 1.70, tier: 'PREMIUM', league_name: 'Ligue fictive ' + id, league_country: 'Pays fictif',
    home_team: 'Dom' + id, away_team: 'Ext' + id, home_team_id: id * 10, away_team_id: id * 10 + 1, kickoff: '2026-12-05T18:00:00Z' });
  const pool = [mk(1, 'Victoire : Away'), mk(2, 'Victoire : Home')];
  const plan = { rank: 1, min_total_odd: 1.5, max_total_odd: 15, max_leg_odd: 1.9, includes_exact_score: false };
  const premier = o => bot.construireFiche(pool, plan, Object.assign({ cibleMinOverride: 1.5, cibleMaxOverride: 15, maxSelectionsOverride: 1 }, o)).selections.map(s => s.pick);
  assert.deepStrictEqual(premier({}), ['Victoire : Away'], 'autres fiches : comportement inchangé');
  assert.deepStrictEqual(premier({ bonus1x2DomicileSeulement: true }), ['Victoire : Home'], 'fiche du jour : le domicile passe devant à cote égale');
  const seule = bot.construireFiche([pool[0]], plan, { cibleMinOverride: 1.5, cibleMaxOverride: 15, maxSelectionsOverride: 1, bonus1x2DomicileSeulement: true });
  assert.deepStrictEqual(seule.selections.map(s => s.pick), ['Victoire : Away'], 'la victoire extérieur reste possible (aucune interdiction)');
});

cas('matchs de club après 20h (05/12) : en dernier lieu, jamais exclus ; sélections nationales non concernées', () => {
  const t = bot.estMatchClubTardif;
  assert.ok(t({ matchTimeHaiti: '20:30', league: 'Liga MX' }) && t({ matchTimeHaiti: '21:00', league: 'Major League Soccer' }));
  assert.ok(!t({ matchTimeHaiti: '19:59', league: 'Liga MX' }), 'avant 20h : normal');
  assert.ok(!t({ matchTimeHaiti: '21:00', league: 'CONCACAF Nations League' }) && !t({ matchTimeHaiti: '20:00', league: 'World Cup - Qualification CONMEBOL' }), 'sélections nationales : normal');
  assert.ok(t({ matchTimeHaiti: '20:15', league: 'FIFA Club World Cup' }), 'compétition de clubs : concernée');
  const sel = (id, heure, ligue) => ({ fixtureId: id, market: 'mk_double_chance', pick: 'Double chance : Domicile/Nul', odd: 1.40, tier: 'SAFE', league: ligue, leagueCountry: 'Pays fictif',
    equipeDomicileId: id * 10, equipeExterieurId: id * 10 + 1, kickoffUtc: '2026-12-05T18:00:00Z', matchTimeHaiti: heure, prioritaire: ligue === 'Grand championnat fictif' });
  const plan = { rank: 1, min_total_odd: 1.3, max_total_odd: 15, max_leg_odd: 1.9, includes_exact_score: false };
  const pool = [sel(1, '20:30', 'Grand championnat fictif'), sel(2, '15:00', 'Petit championnat fictif')];
  const premier = o => bot.construireFiche(pool, plan, Object.assign({ cibleMinOverride: 1.3, cibleMaxOverride: 15, maxSelectionsOverride: 1 }, o)).selections.map(s => s.fixtureId);
  assert.deepStrictEqual(premier({}), [1], 'sans la règle (génération manuelle) : grand championnat d\'abord, comme avant');
  assert.deepStrictEqual(premier({ matchsClubTardifsEnDernier: true }), [2], 'bot automatique : le match de 20h30 passe en dernier');
  const seul = bot.construireFiche([pool[0]], plan, { cibleMinOverride: 1.3, cibleMaxOverride: 15, maxSelectionsOverride: 1, matchsClubTardifsEnDernier: true });
  assert.deepStrictEqual(seul.selections.map(s => s.fixtureId), [1], 'jamais exclu : seul choix possible -> pris');
});

cas('jour pauvre fictif (6 matchs) : une seule fiche, comme avant', () => {
  const r = lancerJour('2027-02-03', 6);
  const normales = r.fiches.filter(f => !/EXACT/.test(f.code));
  assert.ok(normales.length <= 1, `jour pauvre : ${normales.length} fiche(s)`);
  assert.strictEqual(r.ficheDuJour, null, 'le jour pauvre ne passe pas par la fiche du jour');
});

console.log(`\n${ok} test(s) OK`);

// =============================================================================================
// Simulation d'un jour : tout est inventé (équipes « Équipe A12 »…, identifiants fictifs), le réseau
// est remplacé par une fausse réponse, aucune écriture réelle.
// =============================================================================================
function simulerUnJour(jour, nbMatchs, fichierReel) {
  const T0 = Date.parse(jour + 'T00:05:00Z'), reel0 = Date.now();
  const DateReel = Date;
  global.Date = class extends DateReel {
    constructor(...a) { if (a.length) super(...a); else super(T0 + (DateReel.now() - reel0)); }
    static now() { return T0 + (DateReel.now() - reel0); }
  };
  const stReel = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => stReel(fn, Math.min(ms || 0, 5), ...a);
  process.env.SUPABASE_URL = 'https://base-fictive.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive';
  process.env.API_SPORTS_KEY = 'cle-fictive';
  process.env.BOT_TEST_TOKEN = 'jeton-fictif';
  delete process.env.BSD_API_KEY; delete process.env.BBS_API_KEY;

  let g = 0; for (const c of jour) g = (g * 31 + c.charCodeAt(0)) | 0;
  const alea = (() => { let a = g; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
  const entre = (a, b) => Math.round((a + (b - a) * alea()) * 100) / 100;
  const LIGUES = [[39, 'Premier League', 'England'], [140, 'La Liga', 'Spain'], [135, 'Serie A', 'Italy'], [78, 'Bundesliga', 'Germany'], [61, 'Ligue 1', 'France'], [88, 'Eredivisie', 'Netherlands'],
    [94, 'Primeira Liga', 'Portugal'], [203, 'Süper Lig', 'Turkey'], [71, 'Serie A', 'Brazil'], [128, 'Liga Profesional Argentina', 'Argentina'], [253, 'Major League Soccer', 'USA'], [2, 'UEFA Champions League', 'World']];
  const fixtures = [], odds = new Map();
  for (let i = 0; i < nbMatchs; i++) {
    const id = 9000000 + i, L = LIGUES[i % LIGUES.length];
    const h = 8 + Math.floor(alea() * 13), m = alea() < 0.5 ? '00' : '30';
    const f = { fixture: { id, date: `${jour}T${String(h).padStart(2, '0')}:${m}:00-05:00`, status: { short: 'NS' } },
      league: { id: L[0], name: L[1], country: L[2] }, teams: { home: { id: 100000 + 2 * i, name: 'Équipe A' + i }, away: { id: 100001 + 2 * i, name: 'Équipe B' + i } } };
    fixtures.push(f);
    const ph = entre(1.3, 4.5), pa = entre(1.6, 5.5);
    const bets = [
      { id: 1, name: 'Match Winner', values: [{ value: 'Home', odd: String(ph) }, { value: 'Draw', odd: '3.40' }, { value: 'Away', odd: String(pa) }] },
      { id: 5, name: 'Goals Over/Under', values: [{ value: 'Over 1.5', odd: String(entre(1.15, 1.45)) }, { value: 'Over 2.5', odd: String(entre(1.6, 2.3)) }, { value: 'Under 3.5', odd: String(entre(1.25, 1.8)) }, { value: 'Under 4.5', odd: String(entre(1.1, 1.35)) }] },
      { id: 8, name: 'Both Teams Score', values: [{ value: 'Yes', odd: String(entre(1.45, 2.1)) }] },
      { id: 12, name: 'Double Chance', values: [{ value: 'Home/Draw', odd: String(entre(1.1, 1.9)) }, { value: 'Home/Away', odd: String(entre(1.18, 1.35)) }, { value: 'Draw/Away', odd: String(entre(1.1, 2.0)) }] },
      { id: 16, name: 'Total - Home', values: [{ value: 'Over 0.5', odd: String(entre(1.2, 1.3)) }] },
      { id: 17, name: 'Total - Away', values: [{ value: 'Under 2.5', odd: String(entre(1.2, 1.3)) }] }
    ];
    odds.set(String(id), { fixture: f.fixture, league: f.league, bookmakers: [{ id: 8, name: 'Bet365', bets }] });
  }
  // Vrai jour enregistré : une ligne par match « id~MM-JJTHH:MM:SS~ligue id~ligue~pays~domicile~extérieur~paris ».
  if (fichierReel) {
    const NOMS = { 1: 'Match Winner', 5: 'Goals Over/Under', 8: 'Both Teams Score', 12: 'Double Chance', 16: 'Total - Home', 17: 'Total - Away' };
    const idEquipe = s => { let h = 7; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 900000; return 100000 + h; };
    require('fs').readFileSync(fichierReel, 'utf8').split('\n').filter(Boolean).forEach(l => {
      const [id, d, lid, lname, country, home, away, paris] = l.split('~');
      const f = { fixture: { id: Number(id), date: jour.slice(0, 5) + d + '-05:00', status: { short: 'NS' } }, league: { id: Number(lid), name: lname, country },
        teams: { home: { id: idEquipe(home), name: home }, away: { id: idEquipe(away), name: away } } };
      fixtures.push(f);
      const bets = (paris || '').split(';').filter(Boolean).map(b => { const [bid, vals] = b.split(/:(.*)/s);
        return { id: Number(bid), name: NOMS[bid], values: String(vals || '').split(',').filter(Boolean).map(v => { const i = v.lastIndexOf('='); return { value: v.slice(0, i), odd: v.slice(i + 1) }; }) }; });
      odds.set(String(id), { fixture: f.fixture, league: f.league, bookmakers: [{ id: 8, name: 'Bet365', bets }] });
    });
  }
  const PLANS = [{ rank: 1, min_total_odd: 2, max_total_odd: 15.99, max_leg_odd: 1.9, includes_exact_score: false }, { rank: 2, min_total_odd: 15, max_total_odd: 80, max_leg_odd: 1.9, includes_exact_score: false }, { rank: 3, min_total_odd: 20, max_total_odd: 100, max_leg_odd: 1.9, includes_exact_score: true }, { rank: 4, min_total_odd: 50, max_total_odd: null, max_leg_odd: 1.9, includes_exact_score: true }];
  const fiches = []; let logStats = null, seq = 0;
  const rep = (body, status) => ({ ok: (status || 200) < 400, status: status || 200, json: async () => body, text: async () => JSON.stringify(body), headers: { get: () => null } });
  global.fetch = async (url, opt) => {
    const u = new URL(String(url)), meth = (opt && opt.method) || 'GET';
    if (u.hostname !== 'base-fictive.test') return rep({ response: [], errors: [] });
    const table = u.pathname.replace('/rest/v1/', ''), q = decodeURIComponent(u.search);
    if (table.startsWith('rpc/')) {
      const n = table.slice(4);
      if (n === 'increment_api_quota') return rep({ quota_restant: 999, call_count: 1, quota_max: 1000 });
      if (n === 'try_acquire_bot_lock') return rep(true);
      return rep(null);
    }
    if (meth === 'POST') {
      const rows = JSON.parse(opt.body);
      if (table === 'tickets') { const r = rows.map(x => Object.assign({ id: 'fictif-' + (++seq) }, x)); r.forEach(x => fiches.push({ t: x, legs: [] })); return rep(r, 201); }
      if (table === 'ticket_legs') { rows.forEach(l => { const f = fiches.find(x => x.t.id === l.ticket_id); if (f) f.legs.push(l); }); return rep(rows, 201); }
      if (table === 'bot_run_log') { logStats = rows[0].stats; return rep(rows, 201); }
      return rep(rows, 201);
    }
    if (meth === 'DELETE' || meth === 'PATCH') return rep(null, 204);
    if (table === 'api_fixtures_cache') {
      const cle = (q.match(/cle=eq\.([^&]+)/) || [])[1] || '', now = new Date().toISOString();
      if (cle === 'fixtures:' + jour) return rep([{ payload: fixtures, fetched_at: now }]);
      if (cle.startsWith('odds:')) { const o = odds.get(cle.slice(5)); return rep([{ payload: o || { __sansCote: true }, fetched_at: now }]); }
      return rep([]);
    }
    if (table === 'plans') return rep(PLANS);
    return rep([]);
  };
  (async () => {
    const logOrig = console.log; console.log = () => {}; console.warn = () => {}; console.error = () => {};
    const b = require(BOT);
    await b.handler({ queryStringParameters: { token: 'jeton-fictif' } });
    console.log = logOrig;
    const fdj = logStats && logStats.ficheDuJour;
    process.stdout.write(JSON.stringify({ vise: fdj ? fdj.vise : null, ficheDuJour: fdj || null, palier3: logStats && logStats.palier3, palier12: (logStats && logStats.palier12) || null, styles: logStats && logStats.stylesPaliers, cibles: logStats && logStats.ciblesDuJour, classiqueRepli: logStats && logStats.classiqueRepli, filetHauts2: logStats && logStats.palier2FiletHauts,
      fiches: fiches.map(f => ({ code: f.t.code, cote: Number(f.t.total_odd), legs: f.legs.length, fids: f.legs.map(l => l.fixture_id), odds: f.legs.map(l => Number(l.odd)), vict: f.legs.filter(l => l.market === 'mk_1x2').map(l => Number(l.odd)), hauts: f.legs.filter(l => b.estHautParNature(l)).length, surs: f.legs.map(l => ({ pick: l.pick, odd: Number(l.odd), plafond: b.plafondSurPalier12(l) })), p25: f.legs.filter(l => /^Plus de 2\.5/.test(l.pick)).map(l => Number(l.odd)), types: f.legs.map(l => l.market === 'mk_total_buts' ? (/^Moins/.test(l.pick) ? 'Moins' : 'Plus') : l.market.replace('mk_', '')) })) }) + '\n');
  })().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
}
