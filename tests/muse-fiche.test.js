// 21/12 (James : option A « Coller une fiche » ; règles de Muse validées) — lecture du message, règles des paliers,
// rapprochement avec la liste du jour, cote connue, et règlement de « Les deux équipes marquent : Non ».
// Valeurs FICTIVES uniquement (aucune vraie clé). Lancer : node tests/muse-fiche.test.js
process.env.SUPABASE_URL = 'https://base-fictive.test'; process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive'; process.env.API_SPORTS_KEY = 'cle-fictive';
const assert = require('assert');
const M = require('../netlify/functions/lib/muse-fiche.js');
const fn = require('../netlify/functions/muse-fiche.js');
const settle = require('../netlify/functions/bot-settle-results.js')._interne;
let ok = 0;
const cas = async (nom, f) => { await f(); ok++; console.log('OK   ' + nom); };

const P1 = `FICHE 22/12 · PALIER 1
Chelsea - Liverpool | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5 | 1.28
Getafe - Levante | 12:30 | La Liga (Espagne) | Double chance | 1X | 1.30
Man Utd - Everton | 10:30 | Premier League (Angleterre) | Buts domicile | Plus de 0.5 | 1.26
COTE TOTALE : 2.10

Explication : Chelsea marque beaucoup à domicile.`;

// Liste du jour fictive (format API-Sports), heures en UTC (Haïti = UTC-5 en décembre).
const fx = (id, h, a, utc, lid, country) => ({ fixture: { id, date: `2026-12-22T${utc}:00+00:00` }, league: { id: lid, name: lid === 39 ? 'Premier League' : 'La Liga', country },
  teams: { home: { name: h }, away: { name: a } } });
const LISTE = [fx(101, 'Chelsea', 'Liverpool', '20:00', 39, 'England'), fx(102, 'Getafe', 'Levante', '17:30', 140, 'Spain'),
  fx(103, 'Manchester United', 'Everton', '15:30', 39, 'England'), fx(104, 'Manchester City', 'Everton U21', '15:30', 39, 'England'),
  fx(105, 'Real Madrid', 'Sevilla', '20:00', 140, 'Spain')];
const ODDS = { bookmakers: [{ bets: [{ id: 12, values: [{ value: 'Home/Draw', odd: '1.22' }] }, { id: 5, values: [{ value: 'Over 1.5', odd: '1.27' }] }] }] };

(async () => {
  await cas('lecture : 1 fiche, 3 lignes, libellés du bot, explications après COTE TOTALE ignorées', () => {
    const r = M.lireMessage(P1, '2026-12-21');
    assert.strictEqual(r.fiches.length, 1);
    const f = r.fiches[0];
    assert.deepStrictEqual([f.date, f.palier, f.lignes.length, f.coteTotale, f.coteAnnoncee], ['2026-12-22', 1, 3, 2.10, 2.10]);
    assert.deepStrictEqual(f.lignes.map(l => [l.market, l.pick]), [['mk_total_buts', 'Plus de 1.5 buts'], ['mk_double_chance', 'Double chance : X1'], ['mk_total_domicile', 'Domicile : Plus de 0.5 buts']]);
    assert.deepStrictEqual(f.erreurs, []);
  });
  await cas('marchés : autorisés convertis, interdits refusés (corners, mi-temps, seuils hors liste)', () => {
    assert.strictEqual(M.convertirPari('Victoire', 'Extérieur').pick, 'Victoire : Away');
    assert.strictEqual(M.convertirPari('Les 2 équipes marquent', 'Non').pick, 'Les deux équipes marquent : Non');
    assert.strictEqual(M.convertirPari('Total buts', 'Moins de 2.5').risque, true);
    assert.strictEqual(M.convertirPari('Total buts', 'Plus de 1,5').pick, 'Plus de 1.5 buts');
    assert.ok(M.convertirPari('Corners', 'Plus de 8.5').erreur);
    assert.ok(M.convertirPari('Total buts', 'Plus de 4.5').erreur);
    assert.ok(M.convertirPari('Buts domicile', 'Moins de 4.5').erreur);
    assert.ok(M.convertirPari('Double chance', '1').erreur);
  });
  await cas('21/12 (James) : format SANS cote (5 parties) ; explications sans « | » ignorées ; cote facultative', () => {
    const r = M.lireMessage('FICHE 22/12 · PALIER 1\nPourquoi : Chelsea est en forme.\nChelsea - Liverpool | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5\nGetafe - Levante | 12:30 | La Liga (Espagne) | Double chance | 1X | 1.30\nExplication libre, ignorée.', '2026-12-21');
    const f = r.fiches[0];
    assert.strictEqual(f.lignes.length, 2);
    assert.deepStrictEqual(f.lignes.map(l => [l.coteMuse, l.erreurs.length]), [[undefined, 0], [1.30, 0]]);
    assert.deepStrictEqual(r.erreurs, []);
  });
  await cas('21/12 (James) : repères palier 1 = avertissements, JAMAIS des erreurs ; aucune limite du nombre de matchs', () => {
    const lire = (lignes) => { const f = M.lireMessage('FICHE 22/12 · PALIER 1\n' + lignes.join('\n'), '2026-12-21').fiches[0]; return { err: f.erreurs.concat(...f.lignes.map(l => l.erreurs)), av: f.avertissementsRegles.join(' / ') }; };
    const a = lire(['A - B | 15:00 | L | Victoire | Domicile | 1.40', 'C - D | 15:00 | L | Double chance | 1X | 1.25', 'E - F | 15:00 | L | Total buts | Plus de 1.5 | 1.25']);
    assert.deepStrictEqual(a.err, []); assert.ok(/que des pronostics sûrs/.test(a.av), a.av);
    const b = lire(['A - B | 15:00 | L | Victoire | Domicile | 1.45', 'C - D | 15:00 | L | Les 2 équipes marquent | Oui | 1.50']);
    assert.deepStrictEqual(b.err, []); assert.ok(/un seul pronostic risqué/.test(b.av), b.av);
    const huit = Array.from({ length: 8 }, (_, i) => `S${i} - T${i} | 15:00 | L | Double chance | 1X | 1.10`);
    const c = lire(huit);
    assert.deepStrictEqual(c.err, []); assert.ok(!/match\(s\)/.test(c.av), c.av);
  });
  await cas('21/12 (James) : repères palier 2 + ligne (avant 07:00, victoire ext. > 1.40, buts extérieur, sous 1.20) = avertissements', () => {
    const sur = (i) => `S${i} - T${i} | 15:00 | L | Double chance | 1X | 1.30`;
    const f = M.lireMessage('FICHE 22/12 · PALIER 2\n' + ['A - B | 06:30 | L | Victoire | Domicile | 2.40', 'C - D | 15:00 | L | Victoire | Extérieur | 1.90', 'E - F | 15:00 | L | Les 2 équipes marquent | Oui | 1.80', sur(1), sur(2)].join('\n'), '2026-12-21').fiches[0];
    assert.deepStrictEqual(f.erreurs.concat(...f.lignes.map(l => l.erreurs)), []);
    const av = f.avertissementsRegles.join(' / ');
    assert.ok(/2 victoires/.test(av) && /3 pronostics risqués/.test(av), av);
    assert.ok(/avant 07:00/.test(M.avertissementsLigne(f.lignes[0], 2.40).join(' ')));
    assert.ok(/victoire extérieure à 1.90/.test(M.avertissementsLigne(f.lignes[1], 1.90).join(' ')));
    assert.deepStrictEqual(M.avertissementsLigne(f.lignes[3], 1.30), []);
    assert.ok(/sous 1,20/.test(M.avertissementsLigne(f.lignes[3], 1.15).join(' ')));
    assert.ok(/Buts extérieur/.test(M.avertissementsLigne({ market: 'mk_total_exterieur', pick: 'Extérieur : Plus de 0.5 buts' }, 1.40).join(' ')));
  });
  await cas('21/12 (James) : avertissementsFiche sur les matchs GARDÉS ; cote totale > 15 -> avertissement « tous les groupes »', () => {
    const L = (risque, victoire) => ({ l: { risque, victoire }, cote: 2 });
    const r = M.avertissementsFiche(2, [L(true, true), L(true, false), L(false, false), L(false, false), L(false, false)]);
    assert.strictEqual(r.coteTotale, 32);
    assert.ok(r.avertissements.some(a => /hors de 4.00-15.00/.test(a) && /tous les groupes/.test(a)), r.avertissements.join(' / '));
    assert.deepStrictEqual(M.avertissementsFiche(1, [L(false, false), L(false, false)]), { coteTotale: 4, avertissements: [] });
    assert.strictEqual(M.avertissementsFiche(1, [{ l: {}, cote: null }]).coteTotale, null);
  });
  await cas('21/12 (James) : cote approximative = médiane de nos pronostics si connue, sinon valeur moyenne', () => {
    assert.strictEqual(M.coteApprox('Double chance : X1', null), 1.30);
    assert.strictEqual(M.coteApprox('Double chance : X1', { 'Double chance : X1': 1.234 }), 1.23);
    assert.strictEqual(M.coteApprox('Pick inconnu', null), null);
    Object.values(M.COTES_APPROX).forEach(c => assert.ok(c > 1));
  });
  await cas('format : 4 parties refusées, cote illisible, match en double = erreur de LIGNE, date JJ/MM -> année suivante', () => {
    const r = M.lireMessage('FICHE 03/01 · PALIER 1\nA - B | 15:00 | L | Total buts\nC - D | 15:00 | L | Double chance | 1X | abc\nC - D | 16:00 | L | Buts domicile | Plus de 0.5', '2026-12-21');
    const f = r.fiches[0];
    assert.strictEqual(f.date, '2027-01-03');
    assert.ok(/4 parties/.test(f.lignes[0].erreurs.join(' ')));
    assert.ok(/illisible/.test(f.lignes[1].erreurs.join(' ')));
    assert.ok(/déjà à la ligne/.test(f.lignes[2].erreurs.join(' ')));
    assert.deepStrictEqual(f.erreurs, []);
  });
  await cas('rapprochement : nom exact trouvé ; « Man Utd » -> choix proposé ; inversé signalé ; inconnu introuvable', () => {
    const h = f => new Date(f.fixture.date).toISOString().slice(11, 16).replace(/^(\d\d)/, x => String(Number(x) - 5).padStart(2, '0'));
    assert.strictEqual(M.rapprocher({ domicile: 'Chelsea', exterieur: 'Liverpool', heure: '15:00' }, LISTE, h).statut, 'trouve');
    const r = M.rapprocher({ domicile: 'Man Utd', exterieur: 'Everton', heure: '10:30' }, LISTE, h);
    assert.ok(r.statut === 'trouve' ? r.fixture.fixture.id === 103 : r.candidats[0].fixture.fixture.id === 103, JSON.stringify(r.statut));
    assert.strictEqual(M.rapprocher({ domicile: 'Liverpool', exterieur: 'Chelsea', heure: '15:00' }, LISTE, h).statut, 'inverse');
    assert.strictEqual(M.rapprocher({ domicile: 'Ajax', exterieur: 'PSV', heure: '10:30' }, LISTE, h).statut, 'introuvable');
  });
  await cas('cote connue lue dans le cache (double chance X1, plus de 1.5)', () => {
    assert.strictEqual(M.coteConnue(ODDS, 'mk_double_chance', 'Double chance : X1'), 1.22);
    assert.strictEqual(M.coteConnue(ODDS, 'mk_total_buts', 'Plus de 1.5 buts'), 1.27);
    assert.strictEqual(M.coteConnue(ODDS, 'mk_btts', 'Les deux équipes marquent : Oui'), null);
  });
  await cas('fonction : vérification complète sans aucun appel API (lectures base seulement), écart de cote signalé', async () => {
    const appels = [];
    global.fetch = async (url) => {
      const u = decodeURIComponent(String(url)); appels.push(u);
      const rep = b => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
      if (u.includes('cle=eq.fixtures:2026-12-22')) return rep([{ payload: LISTE }]);
      if (u.includes('cle=eq.odds:102')) return rep([{ payload: ODDS }]);
      if (u.includes('/ticket_legs?') && u.includes('tickets!inner(code,play_date,published,sport,bot_type)')) return rep([
        { fixture_id: 105, market: 'mk_double_chance', pick: 'Double chance : X1', tickets: { code: 'BOT-2026-12-22-FOOT-R1', published: true } },
        { fixture_id: 101, market: 'mk_total_buts', pick: 'Moins de 1.5 buts', tickets: { code: 'BOT-2026-12-22-FOOT-R1-P2', published: false } }]);
      if (u.includes('/tickets?') && u.includes('code=like.MUSE*')) return rep([{ code: 'MUSE101500-2026-12-22-FOOT-R1', published: true, created_at: '2026-12-22T20:15:00Z', legs_count: 3 }]);
      return rep([]);
    };
    const r = await fn.verifier(P1, new Date('2026-12-21T23:30:00Z'));
    assert.ok(appels.every(u => u.startsWith('https://base-fictive.test/rest/v1/')), 'seulement la base');
    const [l1, l2] = r.fiches[0].lignes;
    assert.strictEqual(l1.statut, 'trouve'); assert.strictEqual(l1.match.label, 'Chelsea — Liverpool'); assert.strictEqual(l1.match.heure, '15:00');
    assert.deepStrictEqual([l2.cote, l2.coteSource], [1.22, 'site']);   // cote du site passe avant celle de Muse (1.30)
    const P1sans = 'FICHE 22/12 · PALIER 1\nGetafe - Levante | 12:30 | La Liga (Espagne) | Double chance | 1X\nChelsea - Liverpool | 15:00 | Premier League (Angleterre) | Les 2 équipes marquent | Oui';
    const r3 = await fn.verifier(P1sans, new Date('2026-12-21T23:30:00Z'));
    const [a1, a2] = r3.fiches[0].lignes;
    assert.deepStrictEqual([a1.cote, a1.coteSource, a2.cote, a2.coteSource], [1.22, 'site', 1.75, 'approx']);   // pas de cote connue -> approximative
    assert.strictEqual(r3.fiches[0].coteTotale, 2.13);   // 1.22 × 1.75 = 2.135 -> 2.13 (même calcul que l'écran)
    const r2 = await fn.verifier('FICHE 22/12 · PALIER 1\nReal Madrid - Sevilla | 15:00 | La Liga (Espagne) | Double chance | 1X | 1.25\nChelsea - Liverpool | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5 | 1.28', new Date('2026-12-22T20:30:00Z'));
    const m0 = r2.fiches[0].lignes[0].messages, m1 = r2.fiches[0].lignes[1].messages;
    // 25/12 (James) : MÊME pronostic déjà publié -> ERREUR qui bloque (plus un simple avertissement orange).
    const e0 = r2.fiches[0].lignes[0].erreurs;
    assert.ok(e0.some(e => /même prono déjà publié \(fiche AUTO palier 1\) — à retirer/.test(e)), JSON.stringify(e0));
    assert.ok(!m0.some(m => m.type === 'meme'));
    assert.ok(m1.some(m => m.type === 'contraire' && m.niveau === 'rouge' && /fiche AUTO palier 2 \(CACHÉE/.test(m.texte) && /Moins de 1.5 buts/.test(m.texte)), JSON.stringify(m1));
    assert.deepStrictEqual(r2.fiches[0].dejaMuse, [{ heure: '15:15', matchs: 3, publiee: true }]);   // fiche MUSE palier 1 déjà là ce jour-là
    assert.ok(r2.fiches[0].lignes[1].erreurs.some(e => /déjà commencé/.test(e)));
  });
  await cas('23/12 : match INVERSÉ -> choix à toucher, pronostic CONVERTI (X2 -> X1, 1 <-> 2, buts d\'une équipe) et contrôles faits avec le pari converti', async () => {
    const P = (market, pick) => M.inverserPari(market, pick);
    assert.deepStrictEqual(P('mk_double_chance', 'Double chance : X2'), { market: 'mk_double_chance', pick: 'Double chance : X1', change: true });
    assert.deepStrictEqual(P('mk_double_chance', 'Double chance : X1'), { market: 'mk_double_chance', pick: 'Double chance : X2', change: true });
    assert.deepStrictEqual(P('mk_double_chance', 'Double chance : 12'), { market: 'mk_double_chance', pick: 'Double chance : 12', change: false });
    assert.deepStrictEqual(P('mk_1x2', 'Victoire : Away'), { market: 'mk_1x2', pick: 'Victoire : Home', change: true });
    assert.deepStrictEqual(P('mk_basket_1x2', 'Victoire : Home'), { market: 'mk_basket_1x2', pick: 'Victoire : Away', change: true });
    assert.deepStrictEqual(P('mk_total_domicile', 'Domicile : Plus de 0.5 buts'), { market: 'mk_total_exterieur', pick: 'Extérieur : Plus de 0.5 buts', change: true });
    assert.deepStrictEqual(P('mk_basket_total_exterieur', 'Extérieur : Moins de 110.5 points'), { market: 'mk_basket_total_domicile', pick: 'Domicile : Moins de 110.5 points', change: true });
    ['Plus de 2.5 buts', 'Moins de 3.5 buts'].forEach(x => assert.deepStrictEqual(P('mk_total_buts', x), { market: 'mk_total_buts', pick: x, change: false }));
    assert.strictEqual(P('mk_btts', 'Les deux équipes marquent : Non').change, false);
    assert.strictEqual(P('mk_inconnu', 'X'), null);
    // Le pari converti gagne EXACTEMENT quand le pari d'origine gagne avec le score retourné (0-0 à 6-6).
    [['mk_1x2', 'Victoire : Home'], ['mk_1x2', 'Victoire : Away'], ['mk_double_chance', 'Double chance : X1'], ['mk_double_chance', 'Double chance : X2'], ['mk_double_chance', 'Double chance : 12'],
     ['mk_total_buts', 'Plus de 2.5 buts'], ['mk_btts', 'Les deux équipes marquent : Oui'], ['mk_total_domicile', 'Domicile : Plus de 0.5 buts'], ['mk_total_exterieur', 'Extérieur : Moins de 1.5 buts']]
      .forEach(([market, pick]) => { const c = P(market, pick); for (let h = 0; h <= 6; h++) for (let a = 0; a <= 6; a++)
        assert.strictEqual(M.gagne(c.market, c.pick, h, a), M.gagne(market, pick, a, h), `${pick} ${h}-${a}`); });
    global.fetch = async (url) => {
      const u = decodeURIComponent(String(url));
      const rep = b => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
      if (u.includes('cle=eq.fixtures:2026-12-22')) return rep([{ payload: LISTE }]);
      if (u.includes('/ticket_legs?') && u.includes('tickets!inner(code,play_date,published,sport,bot_type)')) return rep([
        { fixture_id: 101, market: 'mk_total_buts', pick: 'Moins de 1.5 buts', tickets: { code: 'BOT-2026-12-22-FOOT-R1-P2', published: false } }]);
      return rep([]);
    };
    const r = await fn.verifier('FICHE 22/12 · PALIER 1\nLiverpool - Chelsea | 15:00 | Premier League (Angleterre) | Double chance | X2 | 1.30\nLiverpool - Chelsea | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5 | 1.28', new Date('2026-12-21T23:30:00Z'));
    const [i1, i2] = r.fiches[0].lignes;
    assert.strictEqual(i1.statut, 'inverse'); assert.deepStrictEqual(i1.erreurs, []);   // plus une erreur rouge : un choix à toucher
    assert.strictEqual(i1.match.label, 'Chelsea — Liverpool');
    assert.deepStrictEqual(i1.inverse, { market: 'mk_double_chance', pick: 'Double chance : X1', change: true });
    assert.strictEqual(i1.pick, 'Double chance : X2');   // l'original reste (si « Aucun » : règlement à la main avec le texte de Muse)
    assert.ok(i2.messages.some(m => m.type === 'contraire'), JSON.stringify(i2.messages));   // déjà publié / contraire aussi vérifié
  });
  await cas('28/12 : nom des fiches du bot = VRAI palier (bot_type), pas le compteur du code', async () => {
    assert.strictEqual(M.nomFiche('BOT-2026-12-23-FOOT-R1-P2', 'fr', 'foot_p3'), 'fiche AUTO palier 3');
    assert.strictEqual(M.nomFiche('BOT-2026-12-23-FOOT-R1-P2', 'fr'), 'fiche AUTO palier 2');
    assert.strictEqual(M.nomFiche('BOT-2026-12-22-FOOT-R1-P3', 'fr'), 'fiche AUTO palier 3');
    assert.strictEqual(M.nomFiche('BOT-2026-12-23-FOOT-R3-EXACT', 'fr', 'foot_exact'), M.nomFiche('BOT-2026-12-23-FOOT-R3-EXACT', 'fr'));
    assert.strictEqual(M.nomFiche('MUSE185741-2026-12-25-FOOT-R1-P2', 'fr'), 'fiche MUSE palier 2');
  });
  await cas('25/12 : MÊME match + MÊME pronostic déjà publié SANS numéro de match (API suspendue) -> erreur qui bloque ; même match dans P1 et P2 collées ensemble -> erreur', async () => {
    global.fetch = async (url) => {
      const u = decodeURIComponent(String(url));
      const rep = b => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
      if (u.includes('/ticket_legs?') && u.includes('tickets!inner(code,play_date,published,sport,bot_type)')) return rep([
        { fixture_id: null, match_label: 'Maccabi Netanya — Hapoel Kfar Saba', market: 'mk_1x2', pick: 'Victoire : Home', tickets: { code: 'MUSE185722-2026-12-25-FOOT-R1', published: true } },
        { fixture_id: null, match_label: 'Persepolis — Chadormalu', market: 'mk_1x2', pick: 'Victoire : Home', tickets: { code: 'MUSE185722-2026-12-25-FOOT-R1', published: true } }]);
      return rep([]);   // aucune liste de matchs (API suspendue)
    };
    const r = await fn.verifier('FICHE 25/12 · PALIER 2\nMaccabi Netanya - Hapoel Kfar Saba | 07:00 | Ligue (Israël) | Victoire | Domicile | 1.40\nChadormalu - Persepolis | 07:45 | Ligue (Iran) | Victoire | Extérieur | 1.50\nStade Tunisien - JS Omrane | 08:00 | Ligue 1 (Tunisie) | Victoire | Domicile | 1.45', new Date('2026-12-24T23:00:00Z'));
    const [a, b2, c] = r.fiches[0].lignes;
    assert.strictEqual(a.statut, 'introuvable');
    assert.ok(a.erreurs.some(e => /même prono déjà publié \(fiche MUSE palier 1\)/.test(e)), JSON.stringify(a.erreurs));
    assert.ok(b2.erreurs.some(e => /même prono déjà publié/.test(e)), 'match écrit dans l\'autre sens, même pari (Extérieur = Persepolis) : ' + JSON.stringify(b2.erreurs));
    assert.deepStrictEqual(c.erreurs, []);   // match différent : rien
    // Pronostic contraire sur le même match (sans numéro) : rouge, jamais bloquant.
    const r2 = await fn.verifier('FICHE 25/12 · PALIER 2\nMaccabi Netanya - Hapoel Kfar Saba | 07:00 | Ligue (Israël) | Double chance | X2 | 1.40', new Date('2026-12-24T23:00:00Z'));
    assert.deepStrictEqual(r2.fiches[0].lignes[0].erreurs, []);
    assert.ok(r2.fiches[0].lignes[0].messages.some(m => m.type === 'contraire' && m.niveau === 'rouge'));
    // P1 et P2 collées ENSEMBLE avec le même match (rien encore en base) : erreur doublon.
    global.fetch = async () => ({ ok: true, status: 200, json: async () => [], text: async () => '[]' });
    const r3 = await fn.verifier('FICHE 25/12 · PALIER 1\nCong An Ha Noi - Bac Ninh | 07:15 | V-League (Vietnam) | Victoire | Domicile | 1.40\nCOTE TOTALE : 1.40\n\nFICHE 25/12 · PALIER 2\nCong An Ha Noi - Bac Ninh | 07:15 | V-League (Vietnam) | Victoire | Domicile | 1.40', new Date('2026-12-24T23:00:00Z'));
    assert.deepStrictEqual(r3.fiches[0].lignes[0].erreurs, []);
    assert.ok(r3.fiches[1].lignes[0].erreurs.some(e => /Cong An Ha Noi — Bac Ninh déjà à la ligne 2/.test(e)), JSON.stringify(r3.fiches[1].lignes[0].erreurs));
  });
  await cas('28/12 : nom proche -> déjà publié / contraire contrôlé POUR CHAQUE match proposé (montré après le choix)', async () => {
    global.fetch = async (url) => {
      const u = decodeURIComponent(String(url));
      const rep = b => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) });
      if (u.includes('cle=eq.fixtures:2026-12-22')) return rep([{ payload: LISTE }]);
      if (u.includes('/ticket_legs?') && u.includes('bot_type')) return rep([{ fixture_id: 103, match_label: 'Manchester United — Everton', market: 'mk_1x2', pick: 'Victoire : Home', tickets: { code: 'BOT-2026-12-22-FOOT-R1-P2', published: true, bot_type: 'foot_p3' } }]);
      return rep([]);
    };
    const ligne = async p => (await fn.verifier('FICHE 22/12 · PALIER 1\nManchester - Everton | 10:30 | Premier League (Angleterre) | ' + p + ' | 1.40', new Date('2026-12-21T23:00:00Z'))).fiches[0].lignes[0];
    const a = await ligne('Victoire | Domicile');
    assert.strictEqual(a.statut, 'choix'); assert.deepStrictEqual(a.erreurs, []);   // rien avant le choix
    const c103 = a.candidats.find(c => c.id === 103), c104 = a.candidats.find(c => c.id === 104);
    assert.ok(c103.deja.erreurs.some(e => /même prono déjà publié \(fiche AUTO palier 3\)/.test(e)), JSON.stringify(c103.deja));
    assert.deepStrictEqual(c104.deja, { erreurs: [], messages: [] });
    assert.ok(a.dejaManuel && Array.isArray(a.dejaManuel.erreurs));
    const b = await ligne('Double chance | X2');
    const d103 = b.candidats.find(c => c.id === 103);
    assert.deepStrictEqual(d103.deja.erreurs, []);
    assert.ok(d103.deja.messages.some(m => m.type === 'contraire' && m.niveau === 'rouge'));
  });
  await cas('21/12 : gagne() = règlement automatique, score par score (0-0 à 6-6), pour chaque pronostic', () => {
    const picks = [['mk_1x2', 'Victoire : Home'], ['mk_1x2', 'Victoire : Away'], ['mk_double_chance', 'Double chance : X1'], ['mk_double_chance', 'Double chance : X2'], ['mk_double_chance', 'Double chance : 12'],
      ['mk_btts', 'Les deux équipes marquent : Oui'], ['mk_btts', 'Les deux équipes marquent : Non']]
      .concat(['Plus de 0.5', 'Plus de 1.5', 'Plus de 2.5', 'Plus de 3.5', 'Moins de 1.5', 'Moins de 2.5', 'Moins de 3.5', 'Moins de 4.5'].map(x => ['mk_total_buts', x + ' buts']))
      .concat(['Plus de 0.5', 'Plus de 1.5', 'Moins de 1.5', 'Moins de 2.5'].map(x => ['mk_total_domicile', 'Domicile : ' + x + ' buts']))
      .concat(['Plus de 0.5', 'Plus de 1.5', 'Moins de 1.5', 'Moins de 2.5'].map(x => ['mk_total_exterieur', 'Extérieur : ' + x + ' buts']));
    picks.forEach(([market, pick]) => { for (let h = 0; h <= 6; h++) for (let a = 0; a <= 6; a++)
      assert.strictEqual(M.gagne(market, pick, h, a), settle.evaluerLeg({ market, pick }, h, a) === 'won', `${pick} ${h}-${a}`); });
  });
  await cas('21/12 : même / autre / CONTRAIRE ; nom des fiches ; cote > 5 inhabituelle', () => {
    const L = (market, pick) => ({ market, pick });
    assert.strictEqual(M.comparerPronos(L('mk_btts', 'Les deux équipes marquent : Oui'), L('mk_btts', 'Les deux équipes marquent : Oui')), 'meme');
    assert.strictEqual(M.comparerPronos(L('mk_btts', 'Les deux équipes marquent : Oui'), L('mk_btts', 'Les deux équipes marquent : Non')), 'contraire');
    assert.strictEqual(M.comparerPronos(L('mk_total_buts', 'Plus de 2.5 buts'), L('mk_total_buts', 'Moins de 2.5 buts')), 'contraire');
    assert.strictEqual(M.comparerPronos(L('mk_total_buts', 'Plus de 1.5 buts'), L('mk_total_buts', 'Moins de 2.5 buts')), 'autre');   // 2 buts : les deux gagnent
    assert.strictEqual(M.comparerPronos(L('mk_1x2', 'Victoire : Home'), L('mk_double_chance', 'Double chance : X2')), 'contraire');
    assert.strictEqual(M.comparerPronos(L('mk_double_chance', 'Double chance : X1'), L('mk_double_chance', 'Double chance : X2')), 'autre');   // nul
    assert.strictEqual(M.comparerPronos(L('mk_btts', 'Les deux équipes marquent : Oui'), L('mk_total_buts', 'Moins de 1.5 buts')), 'contraire');
    assert.strictEqual(M.comparerPronos(L('mk_1x2', 'Victoire : Home'), L('mk_score_exact', 'Score exact : 0:1')), 'contraire');
    assert.strictEqual(M.comparerPronos(L('mk_1x2', 'Victoire : Home'), L('mk_inconnu', 'Bizarre')), 'autre');   // inconnu : jamais « contraire » deviné
    assert.deepStrictEqual(['BOT-2026-12-22-FOOT-R1', 'BOT-2026-12-22-FOOT-R1-P2', 'BOT-2026-12-22-FOOT-R2', 'BOT-2026-12-22-FOOT-R3-EXACT', 'MUSE101500-2026-12-22-FOOT-R1-P2', 'ADM101500-2026-12-22-FOOT-R1'].map(M.nomFiche),
      ['fiche AUTO palier 1', 'fiche AUTO palier 2', 'fiche AUTO grosse cote', 'fiche AUTO score exact', 'fiche MUSE palier 2', 'fiche MAN palier 1']);
    assert.ok(/inhabituelle/.test(M.avertissementsLigne({ market: 'mk_double_chance', pick: 'Double chance : X1' }, 16.8).join(' ')));
    assert.ok(!/inhabituelle/.test(M.avertissementsLigne({ market: 'mk_double_chance', pick: 'Double chance : X1' }, 4.5).join(' ')));
  });
  await cas('21/12 : traductions fr / en / ht complètes ; messages traduits ; aucun « {x} » oublié', () => {
    const fr = Object.keys(M.TEXTES.fr);
    ['en', 'ht'].forEach(L => assert.deepStrictEqual(Object.keys(M.TEXTES[L]).sort(), fr.slice().sort(), L));
    ['fr', 'en', 'ht'].forEach(L => fr.forEach(k => { const v = M.TEXTES[L][k]; assert.ok(v && typeof v === 'string', L + ' ' + k);
      const acc = (x) => (x.match(/\{\w+\}/g) || []).sort().join(); assert.strictEqual(acc(v), acc(M.TEXTES.fr[k]), `paramètres ${L} ${k}`); }));
    const r = M.lireMessage('FICHE 22/12 · PALIER 1\nA - B | 25:00 | L | Corners | Plus de 8.5', '2026-12-21', 'ht');
    const e = r.fiches[0].lignes[0].erreurs.join(' / ');
    assert.ok(/Liy 2 : lè « 25:00 » pa li/.test(e) && /se pa yon mache ki otorize/.test(e), e);
    assert.ok(/^Line 2: time/.test(M.lireMessage('FICHE 22/12 · PALIER 1\nA - B | 25:00 | L | Double chance | 1X', '2026-12-21', 'en').fiches[0].lignes[0].erreurs[0]));
    assert.strictEqual(M.messagesDejaPublie({ market: 'mk_btts', pick: 'Les deux équipes marquent : Oui' }, [{ code: 'BOT-2026-12-22-FOOT-R1', market: 'mk_btts', pick: 'Les deux équipes marquent : Non', published: false }], 'en')[0].texte,
      'Contrary to the AUTO ticket tier 1 (HIDDEN, not published yet) (Les deux équipes marquent : Non)');
    const tout = JSON.stringify(M.avertissementsFiche(2, [{ l: { risque: true, victoire: true }, cote: 9 }, { l: { risque: true, victoire: true }, cote: 9 }, { l: { risque: true }, cote: 1.1 }], 'ht'));
    assert.ok(!/\{\w+\}/.test(tout) && /Repè palye 2 : 2 viktwa/.test(tout), tout);
  });
  await cas('règlement : « Les deux équipes marquent : Non » (Oui inchangé)', () => {
    const L = p => ({ market: 'mk_btts', pick: 'Les deux équipes marquent : ' + p });
    assert.deepStrictEqual([settle.evaluerLeg(L('Oui'), 1, 1), settle.evaluerLeg(L('Oui'), 1, 0), settle.evaluerLeg(L('Non'), 1, 0), settle.evaluerLeg(L('Non'), 2, 1), settle.evaluerLeg(L('Non'), 0, 0)],
      ['won', 'lost', 'won', 'lost', 'won']);
  });
  console.log(`${ok} cas OK`);
})().catch(e => { console.error('ECHEC', e && e.message); process.exit(1); });
