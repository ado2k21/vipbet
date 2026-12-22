/* ============================================================================
   BOT BASKET — VERSION DU 22/12 (règles de Muse, confirmées par James / « Leo »)
   ----------------------------------------------------------------------------
   Gain d'abord. Fiche presque tous les jours, JAMAIS un jour vide tant qu'au moins 2 matchs passent
   les règles, et JAMAIS un retour aux mauvais marchés (les interdits restent à tous les niveaux).

   Règles d'un pronostic (selectionAutoriseeV2) :
     - cote 1,20 à 1,75 (donc victoire à 1,80 et plus impossible) ;
     - NBA : total du match (Plus ou Moins) 1,65 au plus, seuil à au moins 6 points de la projection ;
     - points d'une équipe : 1,65 au plus (1,60 hors NBA), seuil à au moins 5 points de la projection ;
     - hors NBA : victoire 1,65 au plus ; total « Plus de » 1,60 au plus ; total « Moins de » INTERDIT.
   Règles de la fiche (construireFicheBasketV2) :
     - 2 à 6 matchs, de préférence 3 (ordre essayé : 3, 2, 4, 5, 6) ; un seul pronostic par match ;
     - au plus 1 pronostic entre 1,60 et 1,75 ; au plus 2 pronostics à la même cote ;
     - au plus 3 matchs hors NBA (jour SANS NBA : la fiche est entièrement hors NBA, 2 à 6 matchs) ;
     - pour un nombre de matchs donné : la combinaison à la meilleure chance estimée (cote x apprentissage,
       NBA en priorité, pénalité victoire NBA 1,60+ : mêmes fonctions qu'avant, passées en paramètre).
   Niveaux (le premier qui trouve une fiche gagne) :
     0. cote 2,5 à 10 ;
     1. secours 1 : cote 2,0 à 10 ;
     2. secours 2 : cote 2,0 à 10, jusqu'à 2 pronostics entre 1,60 et 1,75 ;
     3. dernier recours : les 2 matchs les plus sûrs, cote 1,80 au moins, victoire et points d'une équipe seulement.
   ============================================================================ */

const COTE_MIN = 1.20;
const COTE_MAX = 1.75;
const ZONE_HAUTE = 1.60;               // 1,60 à 1,75 : au plus 1 par fiche (2 au secours 2)
const VICTOIRE_MAX_HORS_NBA = 1.65;
const PLUS_MAX_HORS_NBA = 1.60;        // total « Plus de » et points d'une équipe, hors NBA
const TOTAL_MAX_NBA = 1.65;
const ECART_TOTAL_NBA = 6;
const EQUIPE_MAX = 1.65;
const ECART_EQUIPE = 5;
const MAX_HORS_NBA = 3;
const K_ORDRE = [3, 2, 4, 5, 6];
const MAX_MEME_COTE = 2;
const NIVEAUX = [
  { niveau: 0, bas: 2.5, haut: 10, zone: 1 },
  { niveau: 1, bas: 2.0, haut: 10, zone: 1 },
  { niveau: 2, bas: 2.0, haut: 10, zone: 2 },
];
const COTE_MIN_DERNIER_RECOURS = 1.80;
const LIMITE_NOEUDS = 400000;

const estNBA = b => String((b && b.league) || '').trim().toUpperCase() === 'NBA';
const estEquipe = m => m === 'mk_basket_total_domicile' || m === 'mk_basket_total_exterieur';
const estMoins = b => /moins/i.test(String(b.pick || ''));
const estPlus = b => /plus/i.test(String(b.pick || ''));

// null = autorisé ; sinon la raison du refus (journal).
function raisonRefusV2(b) {
  const o = Number(b && b.odd);
  if (!Number.isFinite(o) || o < COTE_MIN - 1e-9 || o > COTE_MAX + 1e-9) return 'cote hors 1,20-1,75';
  const nba = estNBA(b);
  const ecart = Number(b.projectionEcart);
  switch (b.market) {
    case 'mk_basket_1x2':
      if (!nba && o > VICTOIRE_MAX_HORS_NBA + 1e-9) return 'victoire hors NBA au-dessus de 1,65';
      return null;
    case 'mk_basket_total':
      if (nba) {
        if (o > TOTAL_MAX_NBA + 1e-9) return 'total NBA au-dessus de 1,65';
        if (b.projectionEcart == null || !Number.isFinite(ecart) || ecart < ECART_TOTAL_NBA) return 'total NBA à moins de 6 points de la projection';
        return null;
      }
      if (estMoins(b)) return 'total « Moins de » hors NBA interdit';
      if (!estPlus(b)) return 'total illisible';
      if (o > PLUS_MAX_HORS_NBA + 1e-9) return 'total « Plus de » hors NBA au-dessus de 1,60';
      return null;
    case 'mk_basket_total_domicile':
    case 'mk_basket_total_exterieur':
      if (o > (nba ? EQUIPE_MAX : PLUS_MAX_HORS_NBA) + 1e-9) return nba ? 'points d\'une équipe au-dessus de 1,65' : 'points d\'une équipe hors NBA au-dessus de 1,60';
      if (b.projectionEcart == null || !Number.isFinite(ecart) || ecart < ECART_EQUIPE) return 'points d\'une équipe à moins de 5 points de la projection';
      return null;
    default:
      return 'marché non accepté';
  }
}
const selectionAutoriseeV2 = b => raisonRefusV2(b) === null;

// Meilleure combinaison de k matchs (une sélection par match) dans [bas ; haut].
function meilleurePourK(jeux, k, bas, haut, contraintes, chanceDe) {
  const { zone, maxHors, marchesOk } = contraintes;
  let best = null, noeuds = 0, nbZone = 0, nbHors = 0;
  const compte = new Map();
  let maxPF = 0;
  jeux.forEach(l => l.forEach(b => { maxPF = Math.max(maxPF, chanceDe(b)); }));
  const minOdd = COTE_MIN;
  function explorer(i, cote, chance, choix) {
    if (++noeuds > LIMITE_NOEUDS) return;
    const restants = k - choix.length;
    if (restants === 0) {
      if (cote >= bas - 1e-9 && cote <= haut + 1e-9 && (!best || chance > best.chance * (1 + 1e-12)
        || (Math.abs(chance - best.chance) <= best.chance * 1e-12 && cote > best.cote))) best = { chance, cote, selections: choix.slice() };
      return;
    }
    if (jeux.length - i < restants) return;
    if (cote * Math.pow(minOdd, restants) > haut + 1e-9) return;
    let maxP = cote;
    for (let t = 0; t < restants; t++) maxP *= jeux[i + t][0].odd;   // jeux triés : plus grosses cotes d'abord
    if (maxP < bas - 1e-9) return;
    if (best && chance * Math.pow(maxPF, restants) < best.chance * (1 - 1e-12)) return;
    for (const b of jeux[i]) {
      if (marchesOk && !marchesOk(b)) continue;
      const c = cote * b.odd;
      if (c > haut + 1e-9) continue;
      const enZone = b.odd >= ZONE_HAUTE - 1e-9;
      if (enZone && nbZone >= zone) continue;
      const hors = !estNBA(b);
      if (hors && nbHors >= maxHors) continue;
      const cle = Math.round(b.odd * 100);
      if ((compte.get(cle) || 0) >= MAX_MEME_COTE) continue;
      compte.set(cle, (compte.get(cle) || 0) + 1);
      if (enZone) nbZone++;
      if (hors) nbHors++;
      choix.push(b);
      explorer(i + 1, c, chance * chanceDe(b), choix);
      choix.pop();
      if (hors) nbHors--;
      if (enZone) nbZone--;
      compte.set(cle, compte.get(cle) - 1);
    }
    explorer(i + 1, cote, chance, choix);
  }
  explorer(0, 1, 1, []);
  return best;
}

function grouperParMatch(pool) {
  const parMatch = new Map();
  pool.forEach(b => {
    if (!parMatch.has(b.gameId)) parMatch.set(b.gameId, []);
    parMatch.get(b.gameId).push(b);
  });
  const jeux = Array.from(parMatch.values());
  jeux.forEach(l => l.sort((a, c) => c.odd - a.odd));
  jeux.sort((a, c) => c[0].odd - a[0].odd);
  return jeux;
}

function enFiche(best, niveau, k) {
  const selections = best.selections;
  const coteTotale = Math.round(best.cote * 100) / 100;
  return {
    selections, coteTotale,
    confiance: Math.round(100 * selections.reduce((s, b) => s + 1 / b.odd, 0) / selections.length),
    valide: selections.length >= 2,
    chanceEstimee: best.chance, kChoisi: k, niveau, version: '22/12'
  };
}

// pool : sélections DÉJÀ annotées (fiabilité, apprentissage, prioriteNBA). chanceDe(b) : chance estimée x facteur.
// Retourne { fiche, niveau, refus } ; fiche null seulement si moins de 2 matchs passent les règles.
function construireFicheBasketV2(pool, chanceDe) {
  const refus = {};
  const autorisees = (pool || []).filter(b => {
    const r = raisonRefusV2(b);
    if (r) refus[r] = (refus[r] || 0) + 1;
    return !r;
  });
  const jourSansNBA = !autorisees.some(estNBA);
  const maxHors = MAX_HORS_NBA;   // 22/12 (James) : 3 matchs hors NBA au maximum, MÊME un jour sans NBA
  const jeux = grouperParMatch(autorisees);
  if (jeux.length < 2) return { fiche: null, niveau: null, refus, autorisees: autorisees.length, jourSansNBA };
  for (const nv of NIVEAUX) {
    for (const k of K_ORDRE) {
      if (k > jeux.length) continue;
      const best = meilleurePourK(jeux, k, nv.bas, nv.haut, { zone: nv.zone, maxHors }, chanceDe);
      if (best) return { fiche: enFiche(best, nv.niveau, k), niveau: nv.niveau, refus, autorisees: autorisees.length, jourSansNBA };
    }
  }
  // Niveau 3 : les 2 matchs les plus sûrs, cote 1,80 au moins, victoire et points d'une équipe seulement.
  const marchesOk = b => b.market === 'mk_basket_1x2' || estEquipe(b.market);
  const best = meilleurePourK(jeux, 2, COTE_MIN_DERNIER_RECOURS, 10, { zone: 2, maxHors, marchesOk }, chanceDe);
  if (best) return { fiche: enFiche(best, 3, 2), niveau: 3, refus, autorisees: autorisees.length, jourSansNBA };
  return { fiche: null, niveau: null, refus, autorisees: autorisees.length, jourSansNBA };
}

module.exports = {
  raisonRefusV2, selectionAutoriseeV2, construireFicheBasketV2,
  CONSTANTES: { COTE_MIN, COTE_MAX, ZONE_HAUTE, VICTOIRE_MAX_HORS_NBA, PLUS_MAX_HORS_NBA, TOTAL_MAX_NBA, ECART_TOTAL_NBA, EQUIPE_MAX, ECART_EQUIPE, MAX_HORS_NBA, K_ORDRE, NIVEAUX, COTE_MIN_DERNIER_RECOURS }
};
