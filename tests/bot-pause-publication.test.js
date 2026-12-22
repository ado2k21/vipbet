// 21/12 (James) : interrupteur « Publication automatique ». Une ligne dans bot_pause_publication
// (play_date, type) => le bot crée la fiche comme avant, mais CACHÉE (published false).
// Base simulée (fetch remplacé) : aucune vraie valeur, URL et clé FICTIVES.
process.env.SUPABASE_URL = 'https://exemple-fictif.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'cle-fictive-de-test';
const assert = require('assert');

let pauses = [];          // lignes simulées de bot_pause_publication
let defauts = [];         // lignes simulées de bot_pause_defaut (« Éteint tous les jours »)
let colonnesAbsentes = false; // simule une base où le SQL du 21/12 n'est pas encore exécuté
let lecturePanne = false; // simule une panne de lecture de la table
let colonneSansAbsente = false; // 22/12 : simule une base sans la colonne sans_secours
let insertions = [];      // tickets insérés
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  const rep = (corps, ok = true, status = 200) => ({ ok, status, json: async () => corps, text: async () => JSON.stringify(corps) });
  if (u.includes('/rest/v1/bot_pause_publication')) {
    if (lecturePanne) return rep({ message: 'panne' }, false, 503);
    if (colonneSansAbsente && u.includes('sans_secours')) return rep({ code: '42703', message: 'column sans_secours does not exist' }, false, 400);
    const d = /play_date=eq\.([0-9-]+)/.exec(u)[1], ty = decodeURIComponent(/type=eq\.([^&]+)/.exec(u)[1]);
    return rep(pauses.filter(p => p.play_date === d && p.type === ty).map(p => ({ type: p.type, sans_secours: !!p.sans_secours })));
  }
  if (u.includes('/rest/v1/bot_pause_defaut')) {
    if (lecturePanne) return rep({ message: 'panne' }, false, 503);
    if (colonneSansAbsente && u.includes('sans_secours')) return rep({ code: '42703', message: 'column sans_secours does not exist' }, false, 400);
    const ty = decodeURIComponent(/type=eq\.([^&]+)/.exec(u)[1]);
    return rep(defauts.filter(x => (x.type || x) === ty).map(x => ({ type: x.type || x, sans_secours: !!x.sans_secours })));
  }
  if (u.endsWith('/rest/v1/tickets') && opts.method === 'POST') {
    const rows = JSON.parse(opts.body);
    if (colonnesAbsentes && ('bot_type' in rows[0] || 'secours_at' in rows[0])) return rep({ code: 'PGRST204', message: "Could not find the 'bot_type' column" }, false, 400);
    insertions.push(rows[0]);
    return rep([{ id: 'id-' + insertions.length, code: rows[0].code }]);
  }
  if (u.endsWith('/rest/v1/ticket_legs') && opts.method === 'POST') return rep([]);
  throw new Error('requête inattendue : ' + u);
};

const bot = require('../netlify/functions/bot-generate-tickets-background.js');
const { publierFiche, estEnPausePublication, lirePausePublication, calculerSecoursAt, stats, resetStats } = bot;
const fiche = { coteTotale: 3.1, selections: [{ fixtureId: 1, market: 'mk_1x2', pick: 'Home', odd: 1.5, tier: 'X' }, { fixtureId: 2, market: 'mk_btts', pick: 'Yes', odd: 2.07, tier: 'X' }] };
const noms = { 1: { label: 'A - B' }, 2: { label: 'C - D' } };
const plan = { rank: 1 };

(async () => {
  let n = 0;
  const cas = async (titre, f) => { resetStats(); insertions = []; defauts = []; colonnesAbsentes = false; colonneSansAbsente = false; await f(); n++; console.log('  ✓ ' + titre); };

  await cas('aucune pause : fiche publiée comme avant', async () => {
    pauses = [];
    assert.strictEqual(await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p1' }), true);
    assert.strictEqual(insertions[0].published, true);
    assert.strictEqual(insertions[0].code, 'BOT-2026-12-22-FOOT-R1');
  });
  await cas('grosse cote en pause le 22/12 : créée CACHÉE, même code, rien d\'autre ne change', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_p3' }];
    assert.strictEqual(await publierFiche({ rank: 2 }, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p3' }), true);
    assert.strictEqual(insertions[0].published, false);
    assert.strictEqual(insertions[0].code, 'BOT-2026-12-22-FOOT-R2');
    assert.deepStrictEqual(stats.fichesCacheesPause, ['foot_p3']);
    assert.deepStrictEqual(stats.erreurs, []);
  });
  await cas('pause du palier 3 : le palier 1 reste publié', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_p3' }];
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p1' });
    assert.strictEqual(insertions[0].published, true);
  });
  await cas('pause pour une AUTRE date : aucun effet', async () => {
    pauses = [{ play_date: '2026-12-23', type: 'foot_p1' }];
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p1' });
    assert.strictEqual(insertions[0].published, true);
  });
  await cas('basket et score exact en pause', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'basket' }, { play_date: '2026-12-22', type: 'foot_exact' }];
    await publierFiche(plan, fiche, '2026-12-22', 'basket', noms, '', { typePause: 'basket' });
    await publierFiche({ rank: 3 }, fiche, '2026-12-22', 'foot', noms, '-EXACT', { typePause: 'foot_exact' });
    assert.deepStrictEqual(insertions.map(x => x.published), [false, false]);
  });
  await cas('panne de lecture : publication NORMALE, et rien dans stats.erreurs (la boucle score exact ne retente pas)', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_exact' }]; lecturePanne = true;
    await publierFiche({ rank: 3 }, fiche, '2026-12-22', 'foot', noms, '-EXACT', { typePause: 'foot_exact' });
    lecturePanne = false;
    assert.strictEqual(insertions.length, 1);
    assert.strictEqual(insertions[0].published, true);
    assert.deepStrictEqual(stats.erreurs, []);
    assert.ok(/bot_pause_/.test(stats.pauseLecture));
  });
  await cas('génération manuelle (options.published) : jamais touchée par la pause', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_p1' }];
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { published: true, codePrefix: 'ADM' });
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { published: true, typePause: 'foot_p1' });
    assert.deepStrictEqual(insertions.map(x => x.published), [true, true]);
  });
  await cas('sans type (anciens appels) : comportement d\'avant, aucune lecture', async () => {
    pauses = []; lecturePanne = true;   // une lecture ferait une erreur : il n'y en a pas
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '');
    lecturePanne = false;
    assert.strictEqual(insertions[0].published, true);
    assert.strictEqual(stats.pauseLecture, null);
  });
  await cas('22/12 « Secours : Non » pour un jour : cachée, AUCUNE heure de secours', async () => {
    pauses = [{ play_date: '2026-12-25', type: 'foot_p3', sans_secours: true }];
    assert.strictEqual(await publierFiche({ rank: 2 }, fiche, '2026-12-25', 'foot', noms, '', { typePause: 'foot_p3' }), true);
    assert.strictEqual(insertions[0].published, false);
    assert.strictEqual(insertions[0].secours_at, null);
    assert.strictEqual(insertions[0].bot_type, 'foot_p3');
    assert.deepStrictEqual(stats.fichesSansSecours, ['foot_p3']);
  });
  await cas('22/12 « Secours : Oui » pour un jour : cachée AVEC heure de secours', async () => {
    pauses = [{ play_date: '2026-12-25', type: 'foot_p3', sans_secours: false }];
    await publierFiche({ rank: 2 }, fiche, '2026-12-25', 'foot', noms, '', { typePause: 'foot_p3' });
    assert.strictEqual(insertions[0].published, false);
    assert.ok(insertions[0].secours_at);
    assert.deepStrictEqual(stats.fichesSansSecours, []);
  });
  await cas('22/12 « Tous les jours » + Secours Non (basket) : cachée sans secours, toute date', async () => {
    pauses = []; defauts = [{ type: 'basket', sans_secours: true }];
    await publierFiche(plan, fiche, '2026-12-30', 'basket', noms, '', { typePause: 'basket' });
    assert.strictEqual(insertions[0].published, false);
    assert.strictEqual(insertions[0].secours_at, null);
  });
  await cas('22/12 « Tous les jours » prime sur « ce jour » (même règle que l\'écran admin)', async () => {
    pauses = [{ play_date: '2026-12-25', type: 'foot_p1', sans_secours: true }]; defauts = [{ type: 'foot_p1', sans_secours: false }];
    assert.deepStrictEqual(await lirePausePublication('2026-12-25', 'foot_p1'), { pause: true, sansSecours: false });
    defauts = [{ type: 'foot_p1', sans_secours: true }]; pauses = [];
    assert.deepStrictEqual(await lirePausePublication('2026-12-25', 'foot_p1'), { pause: true, sansSecours: true });
  });
  await cas('22/12 colonne sans_secours absente : pause lue quand même, secours GARDÉ', async () => {
    colonneSansAbsente = true;
    pauses = [{ play_date: '2026-12-25', type: 'foot_p2', sans_secours: true }];
    await publierFiche(plan, fiche, '2026-12-25', 'foot', noms, '', { typePause: 'foot_p2' });
    assert.strictEqual(insertions[0].published, false);
    assert.ok(insertions[0].secours_at, 'secours gardé quand la colonne manque');
    assert.strictEqual(stats.pauseLecture, null);
  });
  await cas('22/12 Auto : rien ne change (publiée, pas de secours)', async () => {
    pauses = []; defauts = [];
    await publierFiche(plan, fiche, '2026-12-25', 'foot', noms, '', { typePause: 'foot_p1' });
    assert.strictEqual(insertions[0].published, true);
    assert.strictEqual(insertions[0].secours_at, null);
  });
  await cas('estEnPausePublication encode le type', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_p2' }];
    assert.strictEqual(await estEnPausePublication('2026-12-22', 'foot_p2'), true);
    assert.strictEqual(await estEnPausePublication('2026-12-22', 'foot_p1'), false);
  });
  await cas('« Éteint tous les jours » (bot_pause_defaut) : cachée, chaque date', async () => {
    defauts = ['foot_p2'];
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '-P2', { typePause: 'foot_p2' });
    await publierFiche(plan, fiche, '2026-12-30', 'foot', noms, '-P2', { typePause: 'foot_p2' });
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p1' });
    assert.deepStrictEqual(insertions.map(x => x.published), [false, false, true]);
  });
  await cas('bot_type écrit sur chaque fiche ; secours_at seulement si cachée', async () => {
    pauses = [{ play_date: '2026-12-22', type: 'foot_p3' }];
    await publierFiche({ rank: 2 }, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p3' });
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p1' });
    assert.strictEqual(insertions[0].bot_type, 'foot_p3'); assert.ok(insertions[0].secours_at);
    assert.strictEqual(insertions[1].bot_type, 'foot_p1'); assert.strictEqual(insertions[1].secours_at, null);
  });
  await cas('génération manuelle : n\'écrit pas bot_type / secours_at', async () => {
    await publierFiche(plan, fiche, '2026-12-22', 'foot', noms, '', { published: false, codePrefix: 'ADM' });
    assert.ok(!('bot_type' in insertions[0]) && !('secours_at' in insertions[0]));
  });
  await cas('SQL pas encore exécuté (colonnes absentes) : la fiche est quand même créée, cachée si éteinte', async () => {
    colonnesAbsentes = true; pauses = [{ play_date: '2026-12-22', type: 'foot_p3' }];
    assert.strictEqual(await publierFiche({ rank: 2 }, fiche, '2026-12-22', 'foot', noms, '', { typePause: 'foot_p3' }), true);
    assert.strictEqual(insertions.length, 1); assert.strictEqual(insertions[0].published, false);
    assert.deepStrictEqual(stats.erreurs, []); assert.ok(/colonnes/.test(stats.pauseLecture));
  });
  await cas('heure du secours : 21:00 Haïti, sinon +30 min, jamais après premier match - 1 h', async () => {
    const k = h => ({ kickoffUtc: h });
    // 21/12 18:32 Haïti (23:32 UTC) -> 21:00 Haïti = 02:00 UTC le 22
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T15:00:00Z')], new Date('2026-12-21T23:32:00Z')), '2026-12-22T02:00:00.000Z');
    // été (UTC-4) : 21:00 Haïti = 01:00 UTC
    assert.strictEqual(calculerSecoursAt([k('2026-07-12T15:00:00Z')], new Date('2026-07-11T22:30:00Z')), '2026-07-12T01:00:00.000Z');
    // passage tardif 21:20 Haïti -> 21:50
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T15:00:00Z')], new Date('2026-12-22T02:20:00Z')), '2026-12-22T02:50:00.000Z');
    // basket 13:01 Haïti, premier match 19:00 Haïti (00:00 UTC) -> 18:00 Haïti
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T00:00:00Z'), k('2026-12-22T02:30:00Z')], new Date('2026-12-21T18:01:00Z')), '2026-12-21T23:00:00.000Z');
    // match dans moins d'une heure -> maintenant
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T02:30:00Z')], new Date('2026-12-22T02:00:00Z')), '2026-12-22T02:00:00.000Z');
  });
  await cas('22/12 basket : secours à 13:00 le jour des matchs, sinon 1 h avant le premier match', async () => {
    const k = h => ({ kickoffUtc: h });
    // fiche créée la veille 19:00 Haïti (00:00 UTC le 22), matchs le 22 à 19:00 Haïti (00:00 UTC le 23) -> 13:00 Haïti le 22 = 18:00 UTC
    assert.strictEqual(calculerSecoursAt([k('2026-12-23T00:00:00Z')], new Date('2026-12-22T00:00:00Z'), '2026-12-22'), '2026-12-22T18:00:00.000Z');
    // été (UTC-4) : 13:00 Haïti = 17:00 UTC
    assert.strictEqual(calculerSecoursAt([k('2026-07-13T23:00:00Z')], new Date('2026-07-12T23:00:00Z'), '2026-07-13'), '2026-07-13T17:00:00.000Z');
    // premier match à 13:30 Haïti (18:30 UTC) -> 12:30 Haïti
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T18:30:00Z')], new Date('2026-12-22T00:00:00Z'), '2026-12-22'), '2026-12-22T17:30:00.000Z');
    // fiche reportée créée à 13:30 Haïti, premier match 19:00 Haïti -> 18:00 Haïti (23:00 UTC)
    assert.strictEqual(calculerSecoursAt([k('2026-12-23T00:00:00Z')], new Date('2026-12-22T18:30:00Z'), '2026-12-22'), '2026-12-22T23:00:00.000Z');
    // fiche reportée, match dans moins d'une heure -> maintenant
    assert.strictEqual(calculerSecoursAt([k('2026-12-22T19:00:00Z')], new Date('2026-12-22T18:30:00Z'), '2026-12-22'), '2026-12-22T18:30:00.000Z');
  });
  // Le type est donné par le palier, jamais déduit du code (17/12 : grosse cote sous le code R1-P3).
  const src = require('fs').readFileSync(require('path').join(__dirname, '../netlify/functions/bot-generate-tickets-background.js'), 'utf8');
  await cas('correspondance palier -> type dans le bot', async () => {
    const m = /const typePause = (.+);/.exec(src); assert.ok(m, 'ligne typePause introuvable');
    const typeDe = new Function('palier', 'return ' + m[1] + ';');
    assert.strictEqual(typeDe({ nom: 'Palier 1 (2-4, vise 3)' }), 'foot_p1');
    assert.strictEqual(typeDe({ nom: 'Palier 2 (4-15, vise 9)' }), 'foot_p2');
    assert.strictEqual(typeDe({ nom: 'Palier 3 — grosse cote (vise 20)', mode: 'apprenant' }), 'foot_p3');
    assert.strictEqual(typeDe({ nom: 'Palier 3 — grosse cote (vise 20)' }), 'foot_p3');
    assert.strictEqual(typeDe({ nom: 'Fiche unique (2-15, jour pauvre, vise 5)' }), 'foot_p1');
    assert.strictEqual(typeDe({ nom: 'Fiche du jour (2-15, vise 5)', mode: 'ficheDuJour' }), 'foot_p1');
    assert.strictEqual(typeDe({ nom: 'Palier 1/2 réuni (2-15, vise 5)', mode: 'palier12' }), 'foot_p1');
    assert.ok(src.includes("{ typePause: 'foot_exact' }"));
    const basket = require('fs').readFileSync(require('path').join(__dirname, '../netlify/functions/bot-generate-tickets-basket-background.js'), 'utf8');
    assert.ok(basket.includes("{ typePause: 'basket' }"));
  });
  console.log(`bot-pause-publication : ${n} cas OK`);
})().catch(e => { console.error('ÉCHEC', e); process.exit(1); });
