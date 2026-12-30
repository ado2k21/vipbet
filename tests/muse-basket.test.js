// 22/12 (James, option A) : fiche BASKET de Muse collée — lecture, marchés, liste basket, cote du site, règlement. Valeurs fictives.
process.env.SUPABASE_URL = 'https://base-fictive.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive';
const assert = require('assert');
const muse = require('../netlify/functions/lib/muse-fiche.js');
const { evaluerLegBasket } = require('../netlify/functions/bot-settle-results.js')._interne;
const { palierDeFiche } = require('../netlify/functions/lib/palier-fiche.js');
let n = 0; const cas = async (nom, f) => { await f(); n++; console.log('OK   ' + nom); };

const TEXTE = `FICHE 23/12 · BASKET
Boston Celtics - Miami Heat | 19:30 | NBA (USA) | Victoire | Domicile
Denver Nuggets - Utah Jazz | 21:00 | NBA (USA) | Total points | Plus de 221.5
Real Madrid - Barcelona | 14:00 | Euroleague (Europe) | Points domicile | Plus de 80.5
Analyse : Boston très solide à domicile.
COTE TOTALE : 3.10`;

// Liste basket fictive (format API-Sports basketball, date en heure d'Haïti), cotes fictives.
const g = (id, h, a, date, league, country) => ({ id, date, teams: { home: { name: h }, away: { name: a } }, league: { id: 1, name: league }, country: { name: country } });
const LISTE = [g(9001, 'Boston Celtics', 'Miami Heat', '2026-12-23T19:30:00-05:00', 'NBA', 'USA'),
  g(9002, 'Denver Nuggets', 'Utah Jazz', '2026-12-23T21:00:00-05:00', 'NBA', 'USA'),
  g(9003, 'Real Madrid', 'Barcelona', '2026-12-23T14:00:00-05:00', 'Euroleague', 'Europe')];
const ODDS = { 9003: { bookmakers: [{ bets: [{ id: 28, values: [{ value: 'Over 80.5', odd: '1.33' }] }] }] }, 9001: { __sansCote: true } };
const ODDSAPI = [{ home_team: 'Boston Celtics', away_team: 'Miami Heat', bookmakers: [{ markets: [{ key: 'h2h', outcomes: [{ name: 'Boston Celtics', price: 1.41 }, { name: 'Miami Heat', price: 2.9 }] }] }] }];
const appels = [];
global.fetch = async (url) => {
  const u = decodeURIComponent(String(url)); appels.push(u);
  const rep = b => ({ ok: true, status: 200, json: async () => b });
  if (u.includes('provider=eq.api-sports-basketball') && u.includes('cle=eq.games:2026-12-23:hti')) return rep([{ payload: { response: LISTE } }]);
  if (u.includes('provider=eq.api-sports-basketball') && u.includes('cle=eq.oddsapi-odds:2026-12-23')) return rep([{ payload: ODDSAPI }]);
  const m = /provider=eq\.api-sports-basketball&cle=eq\.odds:(\d+)/.exec(u); if (m) return rep(ODDS[m[1]] ? [{ payload: ODDS[m[1]] }] : []);
  if (u.includes('/ticket_legs?') && u.includes('tickets.sport=eq.basket')) return rep([{ fixture_id: 9001, market: 'mk_basket_1x2', pick: 'Victoire : Away', tickets: { code: 'BOT-2026-12-23-BASKET-R1', published: true, sport: 'basket' } }]);
  if (u.includes('/tickets?') && u.includes('code=like.MUSE')) return rep([{ code: 'MUSE101500-2026-12-23-FOOT-R1', published: true, created_at: '2026-12-22T20:00:00Z', legs_count: 3 }]);
  return rep([]);
};
const fn = require('../netlify/functions/muse-fiche.js');

(async () => {
  await cas('lecture : titre BASKET, 3 matchs, marchés convertis comme le bot, explication ignorée', async () => {
    const { fiches, erreurs } = muse.lireMessage(TEXTE, '2026-12-22', 'fr');
    assert.deepStrictEqual(erreurs, []); assert.strictEqual(fiches.length, 1);
    const f = fiches[0]; assert.strictEqual(f.sport, 'basket'); assert.strictEqual(f.palier, 'B'); assert.strictEqual(f.date, '2026-12-23');
    assert.deepStrictEqual(f.erreurs, []); assert.strictEqual(f.lignes.length, 3);
    assert.deepStrictEqual(f.lignes.map(l => [l.market, l.pick]), [['mk_basket_1x2', 'Victoire : Home'], ['mk_basket_total', 'Plus de 221.5 points'], ['mk_basket_total_domicile', 'Domicile : Plus de 80.5 points']]);
    f.lignes.forEach(l => assert.deepStrictEqual(l.erreurs, []));
  });
  await cas('écritures acceptées : majuscules, accents, « points » en plus, Extérieur / Exterieur, « basketball »', async () => {
    const t = `fiche 23/12 - Basketball\nA - B | 19:00 | NBA (USA) | POINTS EXTERIEUR | moins de 99,5 points\nC - D | 20:00 | NBA (USA) | Victoire | Extérieur`;
    const f = muse.lireMessage(t, '2026-12-22', 'fr').fiches[0];
    assert.strictEqual(f.sport, 'basket');
    assert.deepStrictEqual(f.lignes.map(l => l.pick), ['Extérieur : Moins de 99.5 points', 'Victoire : Away']);
  });
  await cas('refus clairs : seuil entier, marché foot dans BASKET, marché basket dans PALIER, handicap', async () => {
    const t = `FICHE 23/12 · BASKET\nA - B | 19:00 | NBA (USA) | Total points | Plus de 221\nC - D | 19:00 | NBA (USA) | Total buts | Plus de 1.5\nE - F | 19:00 | NBA (USA) | Handicap | Domicile -5.5\nFICHE 23/12 · PALIER 1\nG - H | 15:00 | Premier League (Angleterre) | Total points | Plus de 2.5`;
    const fs = muse.lireMessage(t, '2026-12-22', 'fr').fiches;
    assert.ok(/X\.5/.test(fs[0].lignes[0].erreurs[0]));
    assert.ok(/marché foot/.test(fs[0].lignes[1].erreurs[0]));
    assert.ok(/n'est pas un marché autorisé/.test(fs[0].lignes[2].erreurs[0]));
    assert.ok(/FICHE JJ\/MM · BASKET/.test(fs[1].lignes[0].erreurs[0]));
    for (const lang of ['en', 'ht']) { const e = muse.lireMessage(t, '2026-12-22', lang).fiches[0].lignes[1].erreurs[0]; assert.ok(!/\{|marché foot/.test(e), lang + ' : ' + e); }
  });
  await cas('aucune limite pour Muse en basket : pas de repère de palier ni de cote minimale', async () => {
    const f = muse.lireMessage(`FICHE 23/12 · BASKET\nA - B | 19:00 | NBA (USA) | Victoire | Domicile | 1.05\nC - D | 19:00 | NBA (USA) | Victoire | Domicile | 1.10\nE - F | 19:00 | NBA (USA) | Victoire | Extérieur | 3.50\nG - H | 19:00 | NBA (USA) | Victoire | Domicile | 1.02`, '2026-12-22', 'fr').fiches[0];
    assert.deepStrictEqual(f.avertissementsRegles, []);
    f.lignes.forEach(l => assert.deepStrictEqual(muse.avertissementsLigne(l, l.coteMuse, 'fr'), []));
    assert.strictEqual(muse.avertissementsLigne(f.lignes[0], 12.5, 'fr').length, 1, 'faute de frappe signalée');
  });
  await cas('vérification : matchs retrouvés dans la liste basket, cotes du site (API-Sports et NBA), même championnat écrit librement', async () => {
    const out = await fn.verifier(TEXTE, new Date('2026-12-23T03:00:00Z'), 'fr');
    const f = out.fiches[0]; assert.strictEqual(f.sport, 'basket');
    assert.deepStrictEqual(f.lignes.map(l => l.statut), ['trouve', 'trouve', 'trouve']);
    assert.deepStrictEqual(f.lignes.map(l => l.match.id), [9001, 9002, 9003]);
    assert.strictEqual(f.lignes[0].cote, 1.41); assert.strictEqual(f.lignes[0].coteSource, 'site');   // NBA : The Odds API
    assert.strictEqual(f.lignes[2].cote, 1.33); assert.strictEqual(f.lignes[2].coteSource, 'site');   // API-Sports, points domicile
    assert.strictEqual(f.lignes[1].cote, 1.6); assert.strictEqual(f.lignes[1].coteSource, 'approx'); // 22/12 : inconnue -> approximative « Plus de » (1,60), à vérifier
    assert.ok(!appels.some(u => /cle=eq\.(fixtures|odds):/.test(u) && !u.includes('provider=')), 'toujours avec le fournisseur');
    assert.ok(!appels.some(u => u.includes('api-sports.io') || u.includes('the-odds-api')), 'aucun appel API');
  });
  await cas('22/12 : cote approximative basket par type de pari (médiane de nos pronostics, sinon valeur moyenne)', () => {
    assert.strictEqual(muse.coteApproxBasket('mk_basket_1x2', 'Victoire : Home', null), 1.6);
    assert.strictEqual(muse.coteApproxBasket('mk_basket_total', 'Plus de 238.5 points', null), 1.6);
    assert.strictEqual(muse.coteApproxBasket('mk_basket_total', 'Moins de 210.5 points', null), 1.72);
    assert.strictEqual(muse.coteApproxBasket('mk_basket_total_domicile', 'Domicile : Plus de 110.5 points', null), 1.4);
    assert.strictEqual(muse.coteApproxBasket('mk_basket_total_exterieur', 'Extérieur : Moins de 105.5 points', null), 1.65);
    assert.strictEqual(muse.coteApproxBasket('mk_basket_total', 'Plus de 221.5 points', { 'total|plus': 1.83 }), 1.83, 'médiane connue prioritaire');
    assert.strictEqual(muse.coteApproxBasket('mk_inconnu', 'x', null), null);
    assert.strictEqual(muse.cleApproxBasket('mk_basket_total', 'Domicile : 100'), null, 'sans Plus/Moins : jamais deviné');
  });
  await cas('même match dans la fiche basket du bot avec le pronostic contraire -> alerte rouge', async () => {
    const out = await fn.verifier(TEXTE, new Date('2026-12-23T03:00:00Z'), 'fr');
    const m = out.fiches[0].lignes[0].messages; assert.ok(m.some(x => x.niveau === 'rouge' && /Contraire/.test(x.texte) && /basket/.test(x.texte)), JSON.stringify(m));
  });
  await cas('une fiche MUSE FOOT du même jour ne déclenche pas l\'alerte « fiche basket déjà enregistrée »', async () => {
    const out = await fn.verifier(TEXTE, new Date('2026-12-23T03:00:00Z'), 'fr');
    assert.deepStrictEqual(out.fiches[0].dejaMuse, []);
  });
  await cas('liste basket pas encore prête -> avertissement basket, matchs à régler à la main', async () => {
    const out = await fn.verifier(TEXTE.replace('23/12', '24/12'), new Date('2026-12-23T03:00:00Z'), 'fr');
    assert.ok(out.fiches[0].avertissements.some(a => /basket/.test(a) && /19h/.test(a)));
    assert.deepStrictEqual(out.fiches[0].lignes.map(l => l.statut), ['introuvable', 'introuvable', 'introuvable']);
  });
  await cas('règlement automatique : les libellés produits sont lus par le règlement du site (prolongations comprises)', async () => {
    const f = muse.lireMessage(TEXTE, '2026-12-22', 'fr').fiches[0];
    const [v, t, d] = f.lignes;
    assert.strictEqual(evaluerLegBasket(v, 110, 104), 'won'); assert.strictEqual(evaluerLegBasket(v, 99, 104), 'lost');
    assert.strictEqual(evaluerLegBasket(t, 112, 110), 'won'); assert.strictEqual(evaluerLegBasket(t, 110, 111), 'lost');
    assert.strictEqual(evaluerLegBasket(d, 81, 70), 'won'); assert.strictEqual(evaluerLegBasket(d, 80, 90), 'lost');
    const e = muse.lireMessage(`FICHE 23/12 · BASKET\nA - B | 19:00 | NBA (USA) | Points extérieur | Moins de 99.5`, '2026-12-22', 'fr').fiches[0].lignes[0];
    assert.strictEqual(evaluerLegBasket(e, 120, 99), 'won'); assert.strictEqual(evaluerLegBasket(e, 120, 100), 'lost');
  });
  await cas('palier de la fiche publiée = basket (secours et tableau admin)', async () => {
    assert.strictEqual(palierDeFiche({ code: 'MUSE101500-2026-12-23-BASKET-R1', sport: 'basket', total_odd: 1.8 }), 'basket');
    assert.strictEqual(muse.nomFiche('MUSE101500-2026-12-23-BASKET-R1', 'fr'), 'fiche MUSE basket');
    assert.strictEqual(muse.nomFiche('BOT-2026-12-23-BASKET-R1', 'fr'), 'fiche AUTO basket');
  });
  await cas('foot inchangé : fiche PALIER toujours lue comme avant', async () => {
    const f = muse.lireMessage(`FICHE 23/12 · PALIER 2\nChelsea - Liverpool | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5`, '2026-12-22', 'fr').fiches[0];
    assert.strictEqual(f.sport, 'foot'); assert.strictEqual(f.palier, 2); assert.strictEqual(f.lignes[0].pick, 'Plus de 1.5 buts');
  });
  await cas('28/12 : SANS liste basket API-Sports -> matchs NBA lus dans les cotes du jour (The Odds API), numéro négatif comme le bot, cote du site', async () => {
    const avant = global.fetch;
    const EV = [{ id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', commence_time: '2026-12-24T00:30:00Z', home_team: 'Boston Celtics', away_team: 'Miami Heat',
      bookmakers: [{ markets: [{ key: 'h2h', outcomes: [{ name: 'Boston Celtics', price: 1.41 }, { name: 'Miami Heat', price: 2.9 }] }] }] }];
    global.fetch = async (url) => {
      const u = decodeURIComponent(String(url)); const rep = b => ({ ok: true, status: 200, json: async () => b });
      if (u.includes('cle=eq.oddsapi-odds:2026-12-23')) return rep([{ payload: EV }]);
      return rep([]);   // aucune liste games:<date>:hti (API suspendue)
    };
    try {
      const out = await fn.verifier('FICHE 23/12 · BASKET\nBoston Celtics - Miami Heat | 19:30 | NBA (USA) | Victoire | Domicile', new Date('2026-12-23T03:00:00Z'), 'fr');
      const f = out.fiches[0], l = f.lignes[0];
      assert.ok(!f.avertissements.some(a => /liste/i.test(a)), JSON.stringify(f.avertissements));
      assert.strictEqual(l.statut, 'trouve', l.statut);
      assert.strictEqual(l.match.id, require('../netlify/functions/lib/id-source.js').oddsApiIdVersEntier(EV[0].id));
      assert.ok(l.match.id < 0); assert.strictEqual(l.cote, 1.41); assert.strictEqual(l.coteSource, 'site');
      assert.strictEqual(muse.matchsDepuisOddsApi(null), null); assert.strictEqual(muse.matchsDepuisOddsApi([{ id: 'zz' }]), null);
    } finally { global.fetch = avant; }
  });
  console.log(`muse-basket : ${n} cas OK`);
})().catch(e => { console.error('ÉCHEC', e); process.exit(1); });
