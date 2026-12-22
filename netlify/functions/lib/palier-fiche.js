/**
 * 21/12 (James) — À quel palier appartient une fiche ? Même règle côté serveur (secours de 21:00,
 * bot-publish-scheduled.js) et côté admin (copie dans app.js : VB_palierFiche ; un test vérifie qu'elles
 * donnent le même résultat).
 *   1. fiche du bot récente : colonne bot_type (écrite par le bot, jamais devinée) ;
 *   2. fiche collée de Muse : code MUSE…-R1 (palier 1), MUSE…-R1-P2 (palier 2) ou MUSE…-BASKET-R1 (basket) ;
 *   3. basket -> 'basket' ; score exact (score_legs_count > 0 ou code -EXACT) -> 'foot_exact' ;
 *   4. sinon (fiche faite à la main, ancienne fiche du bot) : cote totale < 4 -> palier 1, < 16 -> palier 2, sinon 3.
 */
const TYPES = ['foot_p1', 'foot_p2', 'foot_p3', 'foot_exact', 'basket'];

function palierDeFiche(tk) {
  if (!tk) return null;
  if (TYPES.includes(tk.bot_type)) return tk.bot_type;
  const code = String(tk.code || '');
  if (/^MUSE/.test(code)) return (tk.sport === 'basket' || /-BASKET-/.test(code)) ? 'basket' : /-R1-P2$/.test(code) ? 'foot_p2' : 'foot_p1';   // 22/12 : fiche basket de Muse
  if (tk.sport === 'basket' || tk.sport === 'nba') return 'basket';
  if (Number(tk.score_legs_count) > 0 || /-EXACT/.test(code)) return 'foot_exact';
  const c = Number(tk.total_odd);
  if (!Number.isFinite(c)) return null;
  return c < 4 ? 'foot_p1' : c < 16 ? 'foot_p2' : 'foot_p3';
}

module.exports = { palierDeFiche, TYPES };
