'use strict';
/* 03/12 (James : « une seule fiche du jour remplace les paliers 1 et 2, cote 2-15 au hasard, nombre de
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

cas('30 jours riches fictifs : fiche du jour dans les bornes, grosse cote toujours publiée', () => {
  const nbParMatchs = {};
  for (let i = 0; i < 30; i++) {
    const jour = '2027-01-' + String(1 + i).padStart(2, '0');
    const r = lancerJour(jour, 24);
    const normales = r.fiches.filter(f => !/EXACT/.test(f.code));
    assert.strictEqual(normales.length, 2, `${jour} : 2 fiches normales (fiche du jour + grosse cote), vu ${normales.map(f => f.code)}`);
    const fdj = normales.find(f => f.cote <= 15.99), grosse = normales.find(f => f !== fdj);
    assert.ok(fdj && grosse, `${jour} : une fiche du jour et une grosse cote`);
    const [a, z] = bot.bornesMatchsFicheDuJour(fdj.cote);
    assert.ok(fdj.cote >= 2, `${jour} : fiche du jour >= 2 (${fdj.cote})`);
    assert.ok(fdj.legs >= a && fdj.legs <= z, `${jour} : fiche du jour ${fdj.cote} en ${fdj.legs} matchs (bornes ${a}-${z})`);
    assert.ok(Math.abs(Math.log(fdj.cote / r.vise)) <= Math.log(1.15) + 1e-9, `${jour} : fiche du jour ${fdj.cote} proche de la cible ${r.vise}`);
    // Matchs inventés moins riches que les vrais : la grosse cote peut rester sous 16 ici (option B :
    // meilleure cote atteinte, publiée quand même). Le seuil de 16 est vérifié sur le vrai jour ci-dessous.
    assert.ok(grosse.legs >= 2 && grosse.legs <= 12, `${jour} : grosse cote en 2 à 12 matchs (${grosse.legs})`);
    const communs = fdj.fids.filter(x => grosse.fids.includes(x));
    assert.strictEqual(communs.length, 0, `${jour} : un match n'est jamais dans les deux fiches`);
    nbParMatchs[fdj.legs] = (nbParMatchs[fdj.legs] || 0) + 1;
    // 05/12 : règle des anciens paliers — jamais plus de 2 fois la même cote, ni 2 fois de suite.
    const parCote = {}; let suite = 0, prec = null;
    fdj.odds.forEach(o => { const c = Math.round(o * 100); parCote[c] = (parCote[c] || 0) + 1; suite = c === prec ? suite + 1 : 1; prec = c;
      assert.ok(parCote[c] <= 2 && suite <= 2, `${jour} : fiche du jour avec une cote répétée ${fdj.odds}`); });
  }
  assert.ok(Object.keys(nbParMatchs).length >= 3, `nombre de matchs varié : ${JSON.stringify(nbParMatchs)}`);
  // 05/12 (James : « pas un système fixe, toujours les mêmes 4 paris ») : compositions variées d'un jour à l'autre.
  const formules = {};
  for (let i = 0; i < 30; i++) { const r = lancerJour('2027-01-' + String(1 + i).padStart(2, '0'), 24); const f = r.fiches.find(x => !/EXACT/.test(x.code) && x.cote <= 15.99); const k = f.types.slice().sort().join('+'); formules[k] = (formules[k] || 0) + 1; }
  const plusFrequente = Math.max.apply(null, Object.values(formules));
  console.log('      compositions de la fiche du jour :', Object.keys(formules).length, 'différentes sur 30 jours, la plus fréquente', plusFrequente, 'fois');
  assert.ok(Object.keys(formules).length >= 10 && plusFrequente <= 6, 'formules variées : ' + JSON.stringify(formules));
  console.log('      matchs de la fiche du jour :', JSON.stringify(nbParMatchs));
});

cas('vrai jour enregistré (02/12, cotes publiques) : fiche du jour + grosse cote >= 16', () => {
  const r = lancerJour('2026-12-02', 0, path.join(__dirname, 'donnees', 'foot-2026-12-02.txt'));
  const normales = r.fiches.filter(f => !/EXACT/.test(f.code));
  assert.strictEqual(normales.length, 2, `2 fiches normales, vu ${normales.map(f => f.code + ' ' + f.cote)}`);
  const fdj = normales.find(f => f.cote <= 15.99), grosse = normales.find(f => f !== fdj);
  const [a, z] = bot.bornesMatchsFicheDuJour(fdj.cote);
  assert.ok(fdj.cote >= 2 && fdj.legs >= a && fdj.legs <= z, `fiche du jour ${fdj.cote} en ${fdj.legs} matchs`);
  assert.ok(grosse.cote >= 16 && grosse.legs <= 12, `grosse cote ${grosse.cote} en ${grosse.legs} matchs`);
  assert.ok(grosse.cote >= 0.5 * r.palier3.vise || grosse.cote >= Math.max(...r.palier3.versions.map(v => v.cote)) - 0.01,
    `choix B : au moins la moitié de la cote visée (${r.palier3.vise}) ou la plus haute possible`);
  assert.strictEqual(fdj.fids.filter(x => grosse.fids.includes(x)).length, 0, 'aucun match dans les deux fiches');
  console.log(`      fiche du jour ${fdj.cote} (${fdj.legs} matchs) | grosse cote ${grosse.cote} (${grosse.legs} matchs, visée ${r.palier3.vise})`);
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
    process.stdout.write(JSON.stringify({ vise: fdj ? fdj.vise : null, ficheDuJour: fdj || null, palier3: logStats && logStats.palier3,
      fiches: fiches.map(f => ({ code: f.t.code, cote: Number(f.t.total_odd), legs: f.legs.length, fids: f.legs.map(l => l.fixture_id), odds: f.legs.map(l => Number(l.odd)), types: f.legs.map(l => l.market === 'mk_total_buts' ? (/^Moins/.test(l.pick) ? 'Moins' : 'Plus') : l.market.replace('mk_', '')) })) }) + '\n');
  })().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
}
