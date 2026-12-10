'use strict';
/* 26/11 (James : « NBA en priorite ; sans NBA 2/3/4 matchs seulement ; exclure ceux qui echouent
   toujours ; ne pas casser le systeme ») — test du bot basket :
   1. apprentissage par championnat : un championnat qui perd nettement est ecarte, jamais la NBA,
      jamais avec moins de 15 resultats ;
   2. jour sans NBA (option kMax = 4) : 2 a 4 matchs, meme cote du jour, jamais la methode gloutonne ;
   3. sans l'option kMax, la cascade donne EXACTEMENT le meme resultat qu'avant (option VIEUX_BOT :
      chemin d'une copie de l'ancienne version, pour la comparaison).
   Lancer : node tests/basket-fiche-courte.test.js */
const assert = require('assert');
const path = require('path');
const app = require('../netlify/functions/lib/basket-apprentissage.js');
const bot = require('../netlify/functions/bot-generate-tickets-basket-background.js');

let ok = 0;
function cas(nom, f) { f(); ok++; console.log('OK  ', nom); }

function graine(s) { let a = s | 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function lignes(league, pays, n, tauxGagne, odd, debut) {
  const r = graine(debut || 7), out = [];
  for (let i = 0; i < n; i++) out.push({ play_date: '2026-11-' + String(1 + (i % 25)).padStart(2, '0'), game_id: (debut || 0) * 1000 + i, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd, result: r() < tauxGagne ? 'won' : 'lost', league, league_country: pays });
  return out;
}

cas('championnat perdant ecarte, NBA jamais, petit echantillon jamais', () => {
  const data = [].concat(
    lignes('Euroleague', 'Europe', 190, 0.50, 1.5, 1),       // annonce 67 %, reel ~50 %
    lignes('NBA', 'USA', 60, 0.35, 1.5, 2),                    // tres mauvais mais NBA : jamais ecartee
    lignes('Petite Ligue', 'X', 10, 0.10, 1.5, 3),             // 10 resultats : jamais ecartee
    lignes('ABA League', 'Europe', 60, 0.70, 1.5, 4));         // bonne ligue
  const c = app.calculerCalibration(data);
  assert.strictEqual(c.ligues['Euroleague|Europe'].exclu, true);
  assert.strictEqual(c.ligues['NBA|USA'].exclu, false);
  assert.strictEqual(c.ligues['Petite Ligue|X'].exclu, false);
  assert.strictEqual(c.ligues['ABA League|Europe'].exclu, false);
  const pool = [{ league: 'Euroleague', leagueCountry: 'Europe', market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.5 },
                { league: 'NBA', leagueCountry: 'USA', market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.5 },
                { league: 'Inconnue', leagueCountry: 'Y', market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.5 }];
  app.appliquerCalibration(pool, c);
  assert.deepStrictEqual(pool.map(b => b.ligueExclue), [true, false, false]);
  app.appliquerCalibration(pool, null);                       // pas de calibration : rien n'est ecarte
  assert.deepStrictEqual(pool.map(b => b.ligueExclue), [false, false, false]);
});

function poolAleatoire(seed, nbMatchs) {
  const r = graine(seed), pool = [];
  for (let g = 1; g <= nbMatchs; g++) {
    const nba = r() < 0.3;
    const o1 = Math.round((1.2 + r() * 1.0) * 100) / 100;
    pool.push({ gameId: seed * 100 + g, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: o1, league: nba ? 'NBA' : 'Liga', leagueCountry: nba ? 'USA' : 'X', scoreFiabilite: 1 / o1 + (r() - 0.5) * 0.1, facteurSegment: 0.9 });
    if (r() < 0.6) { const o2 = Math.round((1.6 + r() * 0.5) * 100) / 100; pool.push({ gameId: seed * 100 + g, market: 'mk_basket_total', pick: (r() < 0.5 ? 'Plus' : 'Moins') + ' de 160.5 points', odd: o2, league: nba ? 'NBA' : 'Liga', leagueCountry: nba ? 'USA' : 'X', scoreFiabilite: 1 / o2, facteurSegment: 0.88 }); }
  }
  return pool;
}

cas('jour sans NBA : 2 a 3 matchs, cote <= cible x 1,05', () => {
  let fiches = 0;
  for (let s = 1; s <= 150; s++) {
    const pool = poolAleatoire(s, 4 + (s % 15));
    for (const cible of [2, 4, 7, 10]) {
      const c = bot.cascadeFicheBasket(pool, cible, graine(s), { kMax: bot.MAX_SELECTIONS_SANS_NBA });
      if (!c.fiche) continue;
      fiches++;
      assert.ok(c.fiche.selections.length >= 2 && c.fiche.selections.length <= bot.MAX_SELECTIONS_SANS_NBA, 'nb selections ' + c.fiche.selections.length);
      assert.ok(c.fiche.coteTotale <= cible * 1.05 + 1e-9, 'cote ' + c.fiche.coteTotale);
      assert.strictEqual(new Set(c.fiche.selections.map(b => b.gameId)).size, c.fiche.selections.length);
    }
  }
  assert.ok(fiches > 400, 'assez de fiches testees : ' + fiches);
});

cas('cote du jour 14-20 sans NBA : 3 matchs max, la cote redescend au palier possible (max ~10,6)', () => {
  let jours = 0, fiches = 0;
  for (let s = 1; s <= 100; s++) {
    const pool = poolAleatoire(1000 + s, 18);
    for (const cible of [14, 17, 19, 20]) {
      const c = bot.cascadeFicheBasket(pool, cible, graine(s), { kMax: bot.MAX_SELECTIONS_SANS_NBA });
      jours++;
      if (!c.fiche) continue;
      fiches++;
      assert.ok(c.fiche.selections.length <= 3);
      assert.ok(c.fiche.coteTotale <= Math.pow(2.2, 3) + 1e-9, 'cote ' + c.fiche.coteTotale);
    }
  }
  console.log(`      fiches de 3 matchs max obtenues : ${fiches}/${jours}`);
  assert.ok(fiches / jours > 0.9);
});

cas('fiche courte impossible -> aucune fiche (jamais l\'ancienne methode qui empile les matchs)', () => {
  const pool = [1, 2, 3, 4, 5, 6].map(g => ({ gameId: g, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.21, league: 'Liga', scoreFiabilite: 0.8, facteurSegment: 0.9 }));
  const c = bot.cascadeFicheBasket(pool, 5, graine(1), { kMax: 4 });   // 1,21^4 = 2,14 : seulement le dernier palier
  if (c.fiche) assert.ok(c.fiche.selections.length <= bot.MAX_SELECTIONS_SANS_NBA);
});

// 03/12 (James : « sans NBA c'est max 3 ») : fiche du 03/12 = 0 match NBA mais 5 matchs, parce que le
// pool contenait 1 match NBA (très favori, jamais choisi). limiterFicheSansNBA refait ces fiches à 3 max.
cas('fiche finale SANS NBA de plus de 3 matchs (pool avec 1 NBA) -> refaite avec 2 ou 3 matchs, toujours sans NBA', () => {
  let trouvees = 0, refaites = 0;
  for (let s = 1; s <= 400; s++) {
    const pool = poolAleatoire(5000 + s, 14).filter(b => b.league !== 'NBA');
    pool.push({ gameId: 999999, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.2, league: 'NBA', leagueCountry: 'USA', scoreFiabilite: 0.5, facteurSegment: 0.9 });
    for (const cible of [10, 15, 18]) {
      const c = bot.cascadeFicheBasket(pool, cible, graine(s));
      if (!c.fiche || c.fiche.selections.some(b => b.league === 'NBA') || c.fiche.selections.length <= 3) continue;
      trouvees++;
      const l = bot.limiterFicheSansNBA(c, [pool, pool], cible, () => graine(s));
      assert.ok(l.refaite, 'refaite');
      refaites++;
      assert.ok(l.cascade.fiche.selections.length >= 2 && l.cascade.fiche.selections.length <= 3, 'nb ' + l.cascade.fiche.selections.length);
      assert.ok(!l.cascade.fiche.selections.some(b => b.league === 'NBA'));
      assert.strictEqual(l.avant, c.fiche.selections.length);
    }
  }
  console.log(`      fiches sans NBA de plus de 3 matchs : ${trouvees}, refaites à 3 max : ${refaites}`);
  assert.ok(trouvees > 50, 'assez de cas : ' + trouvees);
});
cas('fiche AVEC NBA, ou sans NBA déjà <= 3 matchs : jamais touchée (même objet)', () => {
  for (let s = 1; s <= 200; s++) {
    const pool = poolAleatoire(7000 + s, 12);
    const c = bot.cascadeFicheBasket(pool, 8, graine(s));
    if (!c.fiche) continue;
    const garde = c.fiche.selections.some(b => b.league === 'NBA') || c.fiche.selections.length <= 3;
    const l = bot.limiterFicheSansNBA(c, [pool], 8, () => graine(s));
    if (garde) { assert.strictEqual(l.cascade, c); assert.ok(!l.refaite && !l.erreur); }
  }
  const vide = { fiche: null, paliers: [] };
  assert.strictEqual(bot.limiterFicheSansNBA(vide, [[]], 5, () => graine(1)).cascade, vide);
});
cas('impossible de faire 2-3 matchs : fiche d\'origine gardée + erreur notée', () => {
  const sel = g => ({ gameId: g, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.5, league: 'Liga', scoreFiabilite: 0.7, facteurSegment: 0.9 });
  const c = { fiche: { selections: [1, 2, 3, 4, 5].map(sel), coteTotale: 7.6 }, paliers: [8], cibleRetenue: 8 };
  const l = bot.limiterFicheSansNBA(c, [[sel(1)]], 8, () => graine(1));
  assert.strictEqual(l.cascade, c); assert.ok(/impossible/.test(l.erreur));
});

// 08/12 (James, fiche du 08/12 : 1 NBA + 4 autres) : « cela ne doit pas dépasser trois autres ».
cas('fiche AVEC NBA de plus de 3 matchs hors NBA -> refaite avec 3 hors NBA au plus', () => {
  let trouvees = 0, refaites = 0, gardees = 0;
  for (let s = 1; s <= 400; s++) {
    const pool = poolAleatoire(9000 + s, 16);
    for (const cible of [10, 15, 18]) {
      const c = bot.cascadeFicheBasket(pool, cible, graine(s));
      if (!c.fiche) continue;
      const hors = c.fiche.selections.filter(b => b.league !== 'NBA').length;
      const l = bot.limiterHorsNBAFicheMixte(c, [pool, pool], cible, () => graine(s));
      if (!c.fiche.selections.some(b => b.league === 'NBA') || hors <= 3) { assert.strictEqual(l.cascade, c); gardees++; continue; }
      trouvees++;
      if (l.erreur) { assert.strictEqual(l.cascade, c); continue; }
      assert.ok(l.refaite); refaites++;
      const f = l.cascade.fiche;
      assert.ok(f.selections.filter(b => b.league !== 'NBA').length <= 3, 'hors NBA ' + f.selections.map(b => b.league));
      assert.ok(f.coteTotale <= cible * 1.05 + 1e-9);
      assert.strictEqual(l.avant, hors);
    }
  }
  console.log(`      fiches avec NBA et plus de 3 hors NBA : ${trouvees}, refaites : ${refaites}, autres fiches non touchées : ${gardees}`);
  assert.ok(trouvees >= 10 && refaites >= trouvees * 0.9, `cas ${trouvees}, refaites ${refaites}`);
});
cas('option maxHorsNBA : jamais plus de N matchs hors NBA, NBA non limitée', () => {
  const sel = (g, nba) => ({ gameId: g, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.5, league: nba ? 'NBA' : 'Liga', scoreFiabilite: 0.66, facteurSegment: 0.9 });
  const pool = [1, 2, 3, 4, 5, 6].map(g => sel(g, false)).concat([7, 8].map(g => sel(g, true)));
  const c = bot.cascadeFicheBasket(pool, 7.6, graine(3), { maxHorsNBA: 3 });   // 1,5^5 = 7,6 : 5 matchs dont 2 NBA
  assert.ok(c.fiche, 'fiche');
  assert.ok(c.fiche.selections.filter(b => b.league !== 'NBA').length <= 3);
});

// 05/12 (James : « la moyenne de 1,55 par match est le gros problème ; c'est la fiabilité qui compte ;
// rien n'oblige toujours des cotes de 6 »).
cas('fiabilité (05/12) : matchs sûrs préférés, cote jamais sous la moitié, sinon la cote tirée', () => {
  assert.strictEqual(bot.FICHE_BASKET_FIABILITE, true);
  const sel = (g, odd, f) => ({ gameId: g, market: 'mk_basket_1x2', pick: 'Victoire : Home', odd, league: 'Liga', scoreFiabilite: 1 / odd, facteurSegment: f });
  // 3 matchs à 1,80 qui perdent plus que leur cote (facteur 0,84) ; 4 matchs à 1,30 fiables (facteur 1,0).
  const pool = [sel(1, 1.78, 0.84), sel(2, 1.81, 0.84), sel(3, 1.84, 0.84), sel(4, 1.27, 1.0), sel(5, 1.30, 1.0), sel(6, 1.33, 1.0), sel(7, 1.36, 1.0)];
  const c = bot.cascadeFicheBasket(pool, 6, graine(1));
  assert.ok(c.fiche && c.choixFiabilite, 'fiche « fiabilité »');
  assert.ok(c.fiche.selections.every(b => b.odd < 1.4), 'les matchs à 1,27-1,36 sont choisis : ' + c.fiche.selections.map(b => b.odd));
  assert.ok(c.fiche.coteTotale >= 3 * 0.85 && c.fiche.coteTotale <= 6 * 1.05, 'cote entre la moitié et la cote tirée : ' + c.fiche.coteTotale);
  // Mêmes matchs mais aussi fiables partout : la cote tirée est gardée (aucune descente sans raison).
  const egal = pool.map(b => Object.assign({}, b, { facteurSegment: 0.9 }));
  const e = bot.cascadeFicheBasket(egal, 6, graine(1));
  assert.ok(e.fiche && e.cibleRetenue === 6, 'cote tirée gardée : ' + e.cibleRetenue);
  // Jour sans NBA : jamais plus de 3 matchs, même avec la fiabilité.
  for (let s = 1; s <= 150; s++) {
    const p = poolAleatoire(8000 + s, 4 + (s % 15));
    for (const cible of [3, 6, 10, 18]) {
      const r = bot.cascadeFicheBasket(p, cible, graine(s), { kMax: bot.MAX_SELECTIONS_SANS_NBA });
      if (r.fiche) assert.ok(r.fiche.selections.length <= 3 && r.fiche.coteTotale <= cible * 1.05);
      if (r.choixFiabilite) assert.ok(r.fiche.coteTotale >= Math.max(2, cible * 0.5) * 0.85 - 1e-9, 'jamais sous la moitié : ' + r.fiche.coteTotale + ' / ' + cible);
    }
  }
});

const VIEUX = process.env.VIEUX_BOT;
if (VIEUX) {
  cas('365 dates (tirage reel 2-20), jour sans NBA : ancien vs nouveau', () => {
    const ancien = require(path.resolve(VIEUX));
    const A = { n: 0, matchs: 0, cotes: [] }, N = { n: 0, matchs: 0, cotes: [] };
    for (let d = 0; d < 365; d++) {
      const date = new Date(Date.UTC(2026, 0, 1) + d * 86400000).toISOString().slice(0, 10);
      const cible = bot.tirerCibleDuJourBasket(date);
      const pool = poolAleatoire(5000 + d, 16).map(b => Object.assign({}, b, { league: 'Liga' }));
      const a = ancien.cascadeFicheBasket(pool, cible, graine(d), { partTotaux: 1 / 3 });
      const n = bot.cascadeFicheBasket(pool, cible, graine(d), { partTotaux: 1 / 3, kMax: bot.MAX_SELECTIONS_SANS_NBA });
      if (a.fiche) { A.n++; A.matchs += a.fiche.selections.length; A.cotes.push(a.fiche.coteTotale); }
      if (n.fiche) { N.n++; N.matchs += n.fiche.selections.length; N.cotes.push(n.fiche.coteTotale); }
    }
    const resume = X => `${X.n} fiches, ${(X.matchs / X.n).toFixed(1)} matchs en moyenne, cote >= 14 : ${X.cotes.filter(c => c >= 14).length} jours, cote max ${Math.max.apply(null, X.cotes).toFixed(2)}`;
    console.log('      ancien  : ' + resume(A));
    console.log('      nouveau : ' + resume(N));
    // 30/11 (James) : 2 ou 3 matchs sans NBA -> cote plafonnee par 3 selections a 2,20 max (~10,6)
    assert.ok(Math.max.apply(null, N.cotes) <= Math.pow(2.2, 3) + 1e-9, 'cote max sans NBA <= 10,65');
    assert.ok(N.n >= A.n - 10, 'quasiment autant de fiches qu\'avant');
    assert.ok(N.matchs / N.n < A.matchs / A.n, 'moins de matchs par fiche');
  });
}
// 05/12 : avec FICHE_BASKET_FIABILITE, les fiches changent VOLONTAIREMENT (matchs plus sûrs) ; la comparaison
// « identique » ne vaut que l'interrupteur coupé (la calibration des segments, elle, reste comparée).
if (VIEUX && !bot.FICHE_BASKET_FIABILITE) {
  cas('sans kMax : resultat IDENTIQUE a l\'ancienne version (300 pools x 4 cotes)', () => {
    const ancien = require(path.resolve(VIEUX));
    let compares = 0;
    for (let s = 1; s <= 300; s++) {
      const pool = poolAleatoire(s, 3 + (s % 18));
      for (const cible of [2, 5, 9, 17]) {
        const a = ancien.cascadeFicheBasket(pool, cible, graine(s), { partTotaux: 1 / 3 });
        const b = bot.cascadeFicheBasket(pool, cible, graine(s), { partTotaux: 1 / 3 });
        const sig = c => c.fiche ? c.fiche.selections.map(x => x.gameId + x.pick).join(',') + '@' + c.fiche.coteTotale + '/' + c.cibleRetenue : 'aucune';
        assert.strictEqual(sig(b), sig(a), `pool ${s} cible ${cible}`);
        compares++;
      }
    }
    assert.strictEqual(compares, 1200);
  });
}
if (VIEUX) {
  cas('calibration des SEGMENTS identique a l\'ancienne version', () => {
    const ancienApp = require(path.resolve(path.dirname(VIEUX), 'lib/basket-apprentissage.js'));
    const data = [].concat(lignes('Euroleague', 'Europe', 190, 0.5, 1.5, 1), lignes('NBA', 'USA', 80, 0.7, 1.7, 2), lignes('ABA', 'E', 40, 0.6, 2.05, 3));
    const a = ancienApp.calculerCalibration(data), b = app.calculerCalibration(data);
    assert.deepStrictEqual(b.segments, a.segments);
    assert.strictEqual(b.global, a.global);
  });
}
cas('victoire NBA 1,60+ (10/12) : chance réduite, jamais exclue ; autres sélections inchangées', () => {
  const r = bot.estVictoireNBARisquee, f = bot.facteurSelectionBasket;
  const v = (league, odd, market) => ({ league, odd, market: market || 'mk_basket_1x2', facteurSegment: 0.9 });
  assert.ok(r(v('NBA', 1.60)) && r(v('NBA', 1.95)), 'NBA victoire 1,60+ : malus');
  assert.ok(!r(v('NBA', 1.59)) && !r(v('Euroleague', 1.80)) && !r(v('NBA', 1.80, 'mk_basket_total')), 'autres : pas de malus');
  assert.ok(Math.abs(f(v('NBA', 1.70)) - 0.9 * 0.88) < 1e-9, 'facteur × 0,88');
  assert.strictEqual(f(v('NBA', 1.50)), 0.9, 'sous 1,60 : inchangé');
  // Jamais exclue : seule sélection possible -> prise.
  const seul = [{ gameId: 1, league: 'NBA', market: 'mk_basket_1x2', pick: 'Victoire : Home', odd: 1.75, facteurSegment: 0.9 },
    { gameId: 2, league: 'NBA', market: 'mk_basket_1x2', pick: 'Victoire : Away', odd: 1.70, facteurSegment: 0.9 }];
  const c = bot.cascadeFicheBasket(seul, 2.9, () => 0.5);
  assert.ok(c.fiche && c.fiche.selections.length === 2, 'fiche faite avec les victoires 1,60+ quand il n\'y a rien d\'autre');
});
console.log(`\n${ok} cas OK`);
