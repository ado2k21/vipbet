// 22/12 : « Copier la liste pour Muse » — championnats suivis, sans cote, matchs à venir, groupés. Valeurs fictives.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://base-fictive.test';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'cle-fictive';
const assert = require('assert');
const { construireListeMuse, handler } = require('../netlify/functions/muse-fiche.js');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
const fx = (id, h, a, utc, lid, name, country) => ({ fixture: { id, date: utc }, league: { id: lid, name, country }, teams: { home: { name: h }, away: { name: a } } });
const L = [
  fx(1, 'Chelsea', 'Liverpool', '2026-12-23T20:00:00+00:00', 39, 'Premier League', 'England'),
  fx(2, 'Getafe', 'Levante', '2026-12-23T17:30:00+00:00', 140, 'La Liga', 'Spain'),
  fx(3, 'Arsenal', 'Everton', '2026-12-23T15:00:00+00:00', 39, 'Premier League', 'England'),
  fx(4, 'Club Inconnu', 'Autre Club', '2026-12-23T18:00:00+00:00', 99999, 'Ligue Régionale', 'Nowhere'),
  fx(5, 'Real Madrid', 'Sevilla', '2026-12-24T02:00:00+00:00', 140, 'La Liga', 'Spain'),   // 23/12 21:00 Haïti
  fx(6, 'Match', 'Demain', '2026-12-24T18:00:00+00:00', 39, 'Premier League', 'England')     // 24/12 : autre date
];
const r = construireListeMuse(L, '2026-12-23', new Date('2026-12-22T23:00:00Z'));
ok(r.matchs === 4 && r.championnats === 2, 'compte : ' + JSON.stringify([r.matchs, r.championnats]));
ok(/^LISTE DES MATCHS 23\/12 · heure d'Haïti/.test(r.texte), 'en-tête');
ok(/ANGLETERRE · Premier League\n10:00  Arsenal - Everton\n15:00  Chelsea - Liverpool/.test(r.texte), 'groupé, trié par heure, heure d\'Haïti');
ok(/ESPAGNE · La Liga\n12:30  Getafe - Levante\n21:00  Real Madrid - Sevilla/.test(r.texte), 'match tard le soir gardé à la bonne date');
ok(!/Inconnu/.test(r.texte), 'championnat non suivi exclu');
ok(!/Demain/.test(r.texte), 'autre date exclue');
ok(!/\d\.\d\d/.test(r.texte), 'aucune cote');
const r2 = construireListeMuse(L, '2026-12-23', new Date('2026-12-23T16:00:00Z'));
ok(!/Arsenal/.test(r2.texte) && /Chelsea/.test(r2.texte), 'match déjà commencé exclu');
ok(construireListeMuse(null, '2026-12-23', new Date()) === null, 'liste absente : null');
(async () => {
  const rh = await handler({ httpMethod: 'POST', headers: {}, body: JSON.stringify({ action: 'liste', date: '2026-12-23' }) });
  ok(rh.statusCode === 401, 'sans session admin : refusé (' + rh.statusCode + ')');
  console.log(`muse-liste : ${n} vérifications OK`);
})().catch(e => { console.error(e); process.exit(1); });
