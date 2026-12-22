// Rappel 20h00 : message seulement sans fiche Muse ; texte neutre ; heure d'Haïti ; lendemain.
const assert = require('assert');
const { construireRappel, partiesHaiti, lendemain } = require('../netlify/functions/rappel-publication.js');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

ok(construireRappel('2026-12-23', [{ id: 1 }], []) === null, 'fiche Muse publiée : aucun message');
const t1 = construireRappel('2026-12-23', [], []);
ok(/23\/12/.test(t1) && /Aucune publication de secours/.test(t1), 'sans fiche cachée');
const t2 = construireRappel('2026-12-23', [], [
  { code: 'BOT-2026-12-23-FOOT-R1-P2', bot_type: 'foot_p2', sport: 'foot', total_odd: 8 },
  { code: 'BOT-2026-12-23-FOOT-R1', bot_type: 'foot_p1', sport: 'foot', total_odd: 3 }]);
ok(/Palier 2, Palier 1 à 21h00\./.test(t2), 'liste des paliers en secours');
// 22/12 : Service B (basket) -> secours le jour des matchs à 13h00 (secours_at réel), foot à 21h00 ce soir.
const t3 = construireRappel('2026-12-23', [], [
  { code: 'BOT-2026-12-22-FOOT-R1', bot_type: 'foot_p1', sport: 'foot', total_odd: 3, secours_at: '2026-12-23T02:00:00Z' },
  { code: 'BOT-2026-12-23-BASKET-R1', bot_type: 'basket', sport: 'basket', total_odd: 3, secours_at: '2026-12-23T18:00:00Z' }]);
ok(/Palier 1 à 21h00 ; Service B le 23\/12 à 13h00\./.test(t3), 'foot 21h00 et Service B 13h00 : ' + t3);
ok(!/bot|foot|match|pari|cote|http|BOT-|MUSE/i.test(t3), 'texte neutre (t3)');
for (const t of [t1, t2]) ok(!/bot|foot|match|pari|cote|http|BOT-|MUSE/i.test(t), 'texte neutre : ' + t);
// 22/12 : paliers « Secours : Non » -> mentionnés, rien ne part tout seul.
const t4 = construireRappel('2026-12-23', [], [], [
  { code: 'BOT-2026-12-23-FOOT-R1', bot_type: 'foot_p1', sport: 'foot', total_odd: 3 },
  { code: 'BOT-2026-12-23-FOOT-R2', bot_type: 'foot_p3', sport: 'foot', total_odd: 22 },
  { code: 'BOT-2026-12-23-FOOT-R1', bot_type: 'foot_p1', sport: 'foot', total_odd: 3 }]);
ok(/Aucune publication de secours/.test(t4) && /Sans secours \(rien ne partira tout seul\) : Palier 1, Palier 3\./.test(t4), 'sans secours : ' + t4);
ok(!/bot|foot|match|pari|cote|http|BOT-|MUSE/i.test(t4), 'texte neutre (t4)');
ok(!/Sans secours/.test(t2), 'pas de ligne sans secours quand il n\'y en a pas');
ok(lendemain('2026-12-31') === '2027-01-01', 'lendemain fin d\'année');
// 20h Haïti : 01h UTC en hiver (UTC-5) ; le 22/12 à 01h UTC = 21/12 20h à Haïti.
const h = partiesHaiti(new Date('2026-12-22T01:00:00Z'));
ok(h.iso === '2026-12-21' && h.heure === 20, 'heure d\'hiver');
const e = partiesHaiti(new Date('2026-07-01T00:00:00Z'));
ok(e.iso === '2026-06-30' && e.heure === 20, 'heure d\'été');
ok(partiesHaiti(new Date('2026-12-22T00:00:00Z')).heure === 19, 'hiver 00h UTC = 19h : rien');
console.log(`rappel-publication : ${n} vérifications OK`);
