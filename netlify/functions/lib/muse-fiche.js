/**
 * ============================================================================
 * VIP BETCOTE — LECTURE ET CONTRÔLE D'UNE FICHE COLLÉE (« Coller une fiche »)
 * Fichier : netlify/functions/lib/muse-fiche.js
 * ----------------------------------------------------------------------------
 * 21/12 (James, option A validée ; règles de Muse validées) : l'admin colle le
 * message de Muse, ce module le lit, contrôle les règles des paliers 1 et 2 et
 * retrouve chaque match dans la liste du jour DÉJÀ enregistrée par le bot
 * (api_fixtures_cache, clé fixtures:<date>) — aucun appel API.
 *
 * Fonctions PURES (aucun accès réseau ni base) : testées dans
 * tests/muse-fiche.test.js. Le point d'entrée HTTP est muse-fiche.js.
 *
 * Format attendu (une fiche = un bloc ; plusieurs blocs possibles) :
 *   FICHE 22/12 · PALIER 1
 *   Chelsea - Liverpool | 15:00 | Premier League (Angleterre) | Total buts | Plus de 1.5
 * 21/12 (James) : Muse NE DONNE PLUS les cotes (5 parties ; une 6ᵉ partie « cote » reste acceptée).
 * Le site met la cote (cache du bot, sinon cote approximative modifiable par l'admin).
 * Lignes sans « | » dans une fiche = explications de Muse : ignorées. « COTE TOTALE » facultative.
 * Seules les erreurs de LECTURE bloquent (ligne illisible, marché inconnu, match commencé, inversé,
 * doublon) ; tout le reste = avertissement orange, l'admin décide (retirer / réajouter / publier).
 * Aucune limite du nombre de matchs (James 21/12).
 * Jamais un match deviné : nom douteux -> choix proposés à l'admin ; introuvable -> signalé.
 * ============================================================================
 */

const HEURE_MIN = 7 * 60;          // repère : aucun match avant 07:00 (heure d'Haïti) — avertissement
const COTE_MIN = 1.20;             // seule règle ferme de Muse : cote sous 1,20 écartée (avertissement à l'écran)
const COTE_MAX_VICTOIRE_EXT = 1.40; // repère (mêmes règles prudentes que le bot B)
const COTE_INHABITUELLE = 5;       // 21/12 : au-dessus, probable faute de frappe (16.8 pour 1.68) — avertissement

// Cote approximative quand le site ne connaît pas la cote du match (James 21/12 : « mets une cote
// approximative, je modifie si je veux »). Remplacée par la médiane de nos propres pronostics récents
// quand elle existe (muse-fiche.js) ; sinon ces valeurs moyennes. Toujours affichée « ≈ à vérifier ».
const COTES_APPROX = {
  'Victoire : Home': 1.80, 'Victoire : Away': 2.40,
  'Double chance : X1': 1.30, 'Double chance : X2': 1.40, 'Double chance : 12': 1.30,
  'Les deux équipes marquent : Oui': 1.75, 'Les deux équipes marquent : Non': 1.95,
  'Plus de 0.5 buts': 1.07, 'Plus de 1.5 buts': 1.28, 'Plus de 2.5 buts': 1.85, 'Plus de 3.5 buts': 2.80,
  'Moins de 1.5 buts': 3.00, 'Moins de 2.5 buts': 1.95, 'Moins de 3.5 buts': 1.35, 'Moins de 4.5 buts': 1.15,
  'Domicile : Plus de 0.5 buts': 1.25, 'Domicile : Plus de 1.5 buts': 1.90,
  'Domicile : Moins de 1.5 buts': 1.45, 'Domicile : Moins de 2.5 buts': 1.15, 'Domicile : Moins de 3.5 buts': 1.05,
  'Extérieur : Plus de 0.5 buts': 1.40, 'Extérieur : Plus de 1.5 buts': 2.40,
  'Extérieur : Moins de 1.5 buts': 1.30, 'Extérieur : Moins de 2.5 buts': 1.10, 'Extérieur : Moins de 3.5 buts': 1.04
};
// 22/12 (James : « pourquoi pas comme le football ? ») : cote approximative BASKET. La ligne de points change à
// chaque match (221.5, 238.5…), donc pas de valeur par pronostic exact comme au foot : une valeur par TYPE de pari
// (victoire, total plus/moins, points d'une équipe plus/moins) = médiane de nos propres pronostics basket récents
// (muse-fiche.js) ; sinon ces valeurs, médianes réelles des 90 jours au 22/12. Toujours « ≈ à vérifier ».
const COTES_APPROX_BASKET = {
  victoire: 1.60, 'total|plus': 1.60, 'total|moins': 1.72, 'equipe|plus': 1.40, 'equipe|moins': 1.65
};
function cleApproxBasket(market, pick) {
  const p = String(pick || '');
  if (market === 'mk_basket_1x2') return 'victoire';
  const sens = /Plus de/i.test(p) ? 'plus' : /Moins de/i.test(p) ? 'moins' : null;
  if (!sens) return null;
  if (market === 'mk_basket_total') return 'total|' + sens;
  if (market === 'mk_basket_total_domicile' || market === 'mk_basket_total_exterieur') return 'equipe|' + sens;
  return null;
}
function coteApproxBasket(market, pick, medianes) {
  const cle = cleApproxBasket(market, pick);
  if (!cle) return null;
  const m = medianes && Number(medianes[cle]);
  if (m > 1) return Math.round(m * 100) / 100;
  return COTES_APPROX_BASKET[cle] || null;
}
function coteApprox(pick, medianes) {
  const m = medianes && Number(medianes[pick]);
  if (m > 1) return Math.round(m * 100) / 100;
  return COTES_APPROX[pick] || null;
}
const PALIERS = {
  1: { coteMin: 2, coteMax: 4, matchsMin: 2, matchsMax: 3 },
  2: { coteMin: 4, coteMax: 15, matchsMin: 4, matchsMax: 7 }
};

// ---------------------------------------------------------------------------
// 21/12 (James : « pas de mauvaise traduction ») : textes de l'écran admin en fr / en / ht.
// La langue est celle de l'admin (envoyée par l'écran) ; français par défaut. Les mots du FORMAT
// de Muse (Domicile, Extérieur, Plus de, FICHE JJ/MM · PALIER N…) restent tels qu'elle les écrit.
// ---------------------------------------------------------------------------
const TEXTES = {
  fr: {
    ligne: 'Ligne {n}',
    e_victoire: 'pronostic « Victoire » : Domicile ou Extérieur', e_dc: 'pronostic « Double chance » : 1X, X2 ou 12',
    e_btts: 'pronostic « Les 2 équipes marquent » : Oui ou Non', e_total: 'pronostic « Total buts » : Plus de 0.5/1.5/2.5/3.5 ou Moins de 1.5/2.5/3.5/4.5',
    e_buts: 'pronostic « {m} » : Plus de 0.5/1.5 ou Moins de 1.5/2.5/3.5', e_marche: '« {m} » n\'est pas un marché autorisé',
    e_date: 'Ligne {n} : date « {d} » illisible (JJ/MM attendu)', e_palier: 'Ligne {n} : palier {p} inconnu (1 ou 2)',
    e_avant_fiche: 'Ligne {n} : match avant toute ligne « FICHE JJ/MM · PALIER N »', e_parties: 'Ligne {n} : {k} parties au lieu de 5 ou 6 (séparées par « | »)',
    e_equipes: 'Ligne {n} : équipes « Domicile - Extérieur » attendues', e_heure: 'Ligne {n} : heure « {h} » illisible (HH:MM)',
    e_cote: 'Ligne {n} : cote « {c} » illisible (la cote est facultative)', e_doublon: 'Ligne {n} : {m} déjà à la ligne {l}',
    e_aucune_fiche: 'Aucune ligne « FICHE JJ/MM · PALIER N » ou « FICHE JJ/MM · BASKET » trouvée',
    e_b_points: 'pronostic « {m} » : Plus de X.5 ou Moins de X.5 (ex. Plus de 221.5)',
    e_b_foot: '« {m} » est un marché foot : il n\'est pas accepté dans une fiche BASKET',
    e_f_basket: '« {m} » est un marché basket : écrivez cette fiche sous « FICHE JJ/MM · BASKET »',
    t_basket: 'basket', f_liste_b: 'Liste des matchs basket du {d} pas encore prête (enregistrée le soir d\'avant, vers 19h) : matchs à régler à la main',
    fiche: 'fiche {o}', t_palier: 'palier {p}', t_grosse: 'grosse cote', t_exact: 'score exact', cachee: ' (CACHÉE, pas encore publiée)',
    m_meme: 'Même pronostic déjà dans la {nom}', m_contraire: 'Contraire à la {nom} ({pick})',
    m_autre: 'Déjà dans la {nom} avec un autre pronostic : {pick}',
    a_sous: 'Cote {c} sous 1,20', a_butsext: 'Repère : pas de « Buts extérieur » aux paliers 1 et 2',
    a_victext: 'Repère : victoire extérieure à {c} (1,40 maximum, sinon X2)', a_avant7: 'Repère : match à {h}, avant 07:00',
    a_inhab: 'Cote {c} inhabituelle (plus de 5) : vérifiez la frappe', a_p1_surs: 'Repère palier 1 : en 3 matchs ou plus, que des pronostics sûrs',
    a_p1_duo: 'Repère palier 1 : en 2 matchs, un seul pronostic risqué', a_p2_vict: 'Repère palier 2 : {n} victoires (1 maximum)',
    a_p2_risk: 'Repère palier 2 : {n} pronostics risqués (2 maximum)',
    a_hors: 'Cote totale {c} hors de {a}-{b} (palier {p}) : publication possible. Vérifiez le plan : VIP 7 JOURS = publiée dans tous les groupes.',
    f_date_passee: 'Date {d} déjà passée', f_liste: 'Liste des matchs du {d} pas encore prête (enregistrée le soir d\'avant, vers 18h30) : matchs à régler à la main',
    f_inverse: 'Ligne {n} : domicile et extérieur inversés ({m}) — corrigez la ligne', f_inverse_np: 'Ligne {n} : domicile et extérieur inversés ({m}) et pronostic impossible à convertir — corrigez la ligne', f_commence: 'Ligne {n} : {m} a déjà commencé',
    f_hors_liste: 'Championnat hors de la liste suivie ({c}, {p})', f_heure: 'Heure de la liste : {a} (Muse : {b})',
    f_cote_site: 'Cote du site : {c} (Muse : {m})', f_doublon: 'Ligne {n} : {m} déjà à la ligne {l}', f_meme_bloque: 'Ligne {n} : même prono déjà publié ({nom}) — à retirer',
    h_methode: 'Méthode non autorisée.', h_admin: 'Vérification admin impossible.', h_json: 'JSON invalide.', h_vide: 'Message vide.',
    h_long: 'Message trop long.', h_impossible: 'Vérification impossible : '
  },
  en: {
    ligne: 'Line {n}',
    e_victoire: '« Victoire » pick: Domicile or Extérieur', e_dc: '« Double chance » pick: 1X, X2 or 12',
    e_btts: '« Les 2 équipes marquent » pick: Oui or Non', e_total: '« Total buts » pick: Plus de 0.5/1.5/2.5/3.5 or Moins de 1.5/2.5/3.5/4.5',
    e_buts: '« {m} » pick: Plus de 0.5/1.5 or Moins de 1.5/2.5/3.5', e_marche: '« {m} » is not an allowed market',
    e_date: 'Line {n}: date « {d} » unreadable (DD/MM expected)', e_palier: 'Line {n}: unknown tier {p} (1 or 2)',
    e_avant_fiche: 'Line {n}: match before any « FICHE DD/MM · PALIER N » line', e_parties: 'Line {n}: {k} parts instead of 5 or 6 (separated by « | »)',
    e_equipes: 'Line {n}: teams « Home - Away » expected', e_heure: 'Line {n}: time « {h} » unreadable (HH:MM)',
    e_cote: 'Line {n}: odds « {c} » unreadable (odds are optional)', e_doublon: 'Line {n}: {m} already on line {l}',
    e_aucune_fiche: 'No « FICHE DD/MM · PALIER N » or « FICHE DD/MM · BASKET » line found',
    e_b_points: '« {m} » pick: Plus de X.5 or Moins de X.5 (e.g. Plus de 221.5)',
    e_b_foot: '« {m} » is a football market: not accepted in a BASKET ticket',
    e_f_basket: '« {m} » is a basketball market: write this ticket under « FICHE DD/MM · BASKET »',
    t_basket: 'basketball', f_liste_b: 'Basketball match list for {d} not ready yet (saved the evening before, around 7 pm): matches to settle by hand',
    fiche: '{o} ticket', t_palier: 'tier {p}', t_grosse: 'big odds', t_exact: 'exact score', cachee: ' (HIDDEN, not published yet)',
    m_meme: 'Same pick already in the {nom}', m_contraire: 'Contrary to the {nom} ({pick})',
    m_autre: 'Already in the {nom} with another pick: {pick}',
    a_sous: 'Odds {c} below 1.20', a_butsext: 'Guideline: no « Away goals » in tiers 1 and 2',
    a_victext: 'Guideline: away win at {c} (1.40 maximum, otherwise X2)', a_avant7: 'Guideline: match at {h}, before 07:00',
    a_inhab: 'Unusual odds {c} (above 5): check for a typo', a_p1_surs: 'Tier 1 guideline: with 3 matches or more, safe picks only',
    a_p1_duo: 'Tier 1 guideline: with 2 matches, only one risky pick', a_p2_vict: 'Tier 2 guideline: {n} wins (1 maximum)',
    a_p2_risk: 'Tier 2 guideline: {n} risky picks (2 maximum)',
    a_hors: 'Total odds {c} outside {a}-{b} (tier {p}): publishing is possible. Check the plan: VIP 7 DAYS = published in all groups.',
    f_date_passee: 'Date {d} already past', f_liste: 'Match list for {d} not ready yet (saved the evening before, around 6:30 pm): matches to settle by hand',
    f_inverse: 'Line {n}: home and away reversed ({m}) — fix the line', f_inverse_np: 'Line {n}: home and away reversed ({m}) and the pick cannot be converted — fix the line', f_commence: 'Line {n}: {m} has already started',
    f_hors_liste: 'League outside the followed list ({c}, {p})', f_heure: 'Time in the list: {a} (Muse: {b})',
    f_cote_site: 'Site odds: {c} (Muse: {m})', f_doublon: 'Line {n}: {m} already on line {l}', f_meme_bloque: 'Line {n}: same pick already published ({nom}) — remove it',
    h_methode: 'Method not allowed.', h_admin: 'Admin check impossible.', h_json: 'Invalid JSON.', h_vide: 'Empty message.',
    h_long: 'Message too long.', h_impossible: 'Check impossible: '
  },
  ht: {
    ligne: 'Liy {n}',
    e_victoire: 'pwonostik « Victoire » : Domicile oswa Extérieur', e_dc: 'pwonostik « Double chance » : 1X, X2 oswa 12',
    e_btts: 'pwonostik « Les 2 équipes marquent » : Oui oswa Non', e_total: 'pwonostik « Total buts » : Plus de 0.5/1.5/2.5/3.5 oswa Moins de 1.5/2.5/3.5/4.5',
    e_buts: 'pwonostik « {m} » : Plus de 0.5/1.5 oswa Moins de 1.5/2.5/3.5', e_marche: '« {m} » se pa yon mache ki otorize',
    e_date: 'Liy {n} : dat « {d} » pa li (JJ/MM)', e_palier: 'Liy {n} : palye {p} enkoni (1 oswa 2)',
    e_avant_fiche: 'Liy {n} : match anvan okenn liy « FICHE JJ/MM · PALIER N »', e_parties: 'Liy {n} : {k} pati olye 5 oswa 6 (separe ak « | »)',
    e_equipes: 'Liy {n} : fòk ekip yo ekri « Domisil - Deyò »', e_heure: 'Liy {n} : lè « {h} » pa li (HH:MM)',
    e_cote: 'Liy {n} : kòt « {c} » pa li (kòt la pa obligatwa)', e_doublon: 'Liy {n} : {m} deja nan liy {l}',
    e_aucune_fiche: 'Pa gen okenn liy « FICHE JJ/MM · PALIER N » oswa « FICHE JJ/MM · BASKET »',
    e_b_points: 'pwonostik « {m} » : Plus de X.5 oswa Moins de X.5 (egz. Plus de 221.5)',
    e_b_foot: '« {m} » se yon mache foutbòl : li pa aksepte nan yon fich BASKET',
    e_f_basket: '« {m} » se yon mache baskèt : ekri fich sa a anba « FICHE JJ/MM · BASKET »',
    t_basket: 'baskèt', f_liste_b: 'Lis match baskèt {d} yo poko pare (li anrejistre aswè anvan, vè 7è) : match pou regle alamen',
    fiche: 'fich {o}', t_palier: 'palye {p}', t_grosse: 'gwo kòt', t_exact: 'skò egzak', cachee: ' (KACHE, poko pibliye)',
    m_meme: 'Menm pwonostik la deja nan {nom}', m_contraire: 'Kontrè ak {nom} ({pick})',
    m_autre: 'Deja nan {nom} ak yon lòt pwonostik : {pick}',
    a_sous: 'Kòt {c} anba 1,20', a_butsext: 'Repè : pa gen « Gòl deyò » nan palye 1 ak 2',
    a_victext: 'Repè : viktwa deyò a {c} (1,40 maksimòm, sinon X2)', a_avant7: 'Repè : match a {h}, anvan 07:00',
    a_inhab: 'Kòt {c} dwòl (plis pase 5) : verifye sa w tape a', a_p1_surs: 'Repè palye 1 : ak 3 match oswa plis, se pwonostik ki sèten sèlman',
    a_p1_duo: 'Repè palye 1 : ak 2 match, yon sèl pwonostik ki riske', a_p2_vict: 'Repè palye 2 : {n} viktwa (1 maksimòm)',
    a_p2_risk: 'Repè palye 2 : {n} pwonostik ki riske (2 maksimòm)',
    a_hors: 'Kòt total {c} pa nan {a}-{b} (palye {p}) : ou ka pibliye. Verifye plan an : VIP 7 JOU = pibliye nan tout gwoup yo.',
    f_date_passee: 'Dat {d} deja pase', f_liste: 'Lis match {d} yo poko pare (li anrejistre aswè anvan, vè 6:30) : match pou regle alamen',
    f_inverse: 'Liy {n} : domisil ak deyò envèse ({m}) — korije liy lan', f_inverse_np: 'Liy {n} : domisil ak deyò envèse ({m}) epi pwonostik la pa ka konvèti — korije liy lan', f_commence: 'Liy {n} : {m} deja kòmanse',
    f_hors_liste: 'Chanpyona ki pa nan lis nou swiv la ({c}, {p})', f_heure: 'Lè nan lis la : {a} (Muse : {b})',
    f_cote_site: 'Kòt sit la : {c} (Muse : {m})', f_doublon: 'Liy {n} : {m} deja nan liy {l}', f_meme_bloque: 'Liy {n} : menm pwono deja pibliye ({nom}) — retire l',
    h_methode: 'Metòd sa a pa otorize.', h_admin: 'Pa ka verifye admin nan.', h_json: 'JSON pa valab.', h_vide: 'Mesaj la vid.',
    h_long: 'Mesaj la twò long.', h_impossible: 'Pa ka verifye : '
  }
};
function trad(lang) {
  const d = TEXTES[lang] || TEXTES.fr;
  return (cle, p) => String(d[cle] != null ? d[cle] : TEXTES.fr[cle]).replace(/\{(\w+)\}/g, (x, k) => (p && p[k] != null ? p[k] : x));
}

// Texte sans accents, en minuscules, espaces simples.
function normaliser(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’'`]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Marchés autorisés -> code et libellé du bot (le règlement automatique lit ces libellés).
// Renvoie { market, pick, risque } ou { erreur }.
// 22/12 (James, option A) : marchés BASKET acceptés dans une fiche « FICHE JJ/MM · BASKET » (mêmes libellés que le bot,
// réglés tout seuls par bot-settle-results.js, prolongations comprises). Aucune limite de cote ni de matchs pour Muse.
const MARCHES_FOOT = ['double chance', 'les 2 equipes marquent', 'les deux equipes marquent', 'total buts', 'buts domicile', 'buts exterieur'];
const MARCHES_BASKET = ['total points', 'points domicile', 'points exterieur'];
function convertirPariBasket(marche, prono, lang) {
  const T = trad(lang);
  const m = normaliser(marche), p = normaliser(prono).replace(',', '.');
  const seuil = /^(plus|moins) de (\d+\.5)(?: points?)?$/.exec(p);
  const lib = () => `${seuil[1] === 'plus' ? 'Plus' : 'Moins'} de ${seuil[2]} points`;
  if (m === 'victoire') {
    if (p === 'domicile') return { market: 'mk_basket_1x2', pick: 'Victoire : Home', risque: true, victoire: true };
    if (p === 'exterieur') return { market: 'mk_basket_1x2', pick: 'Victoire : Away', risque: true, victoire: true };
    return { erreur: T('e_victoire') };
  }
  if (m === 'total points') {
    if (!seuil) return { erreur: T('e_b_points', { m: marche.trim() }) };
    return { market: 'mk_basket_total', pick: lib(), risque: false };
  }
  if (m === 'points domicile' || m === 'points exterieur') {
    if (!seuil) return { erreur: T('e_b_points', { m: marche.trim() }) };
    const dom = m === 'points domicile';
    return { market: dom ? 'mk_basket_total_domicile' : 'mk_basket_total_exterieur', pick: (dom ? 'Domicile : ' : 'Extérieur : ') + lib(), risque: false };
  }
  if (MARCHES_FOOT.includes(m)) return { erreur: T('e_b_foot', { m: String(marche).trim() }) };
  return { erreur: T('e_marche', { m: String(marche).trim() }) };
}

function convertirPari(marche, prono, lang, sport) {
  if (sport === 'basket') return convertirPariBasket(marche, prono, lang);
  const T = trad(lang);
  const m = normaliser(marche), p = normaliser(prono).replace(',', '.');
  if (MARCHES_BASKET.includes(m)) return { erreur: T('e_f_basket', { m: String(marche).trim() }) };
  const seuil = /^(plus|moins) de (\d+(?:\.\d+)?)$/.exec(p);
  const nb = seuil ? Number(seuil[2]) : null, plus = seuil && seuil[1] === 'plus';
  const autorise = (liste) => seuil && liste[plus ? 'plus' : 'moins'].includes(nb);
  const libSeuil = () => `${plus ? 'Plus' : 'Moins'} de ${seuil[2].includes('.') ? seuil[2] : seuil[2] + '.0'} buts`;
  if (m === 'victoire') {
    if (p === 'domicile') return { market: 'mk_1x2', pick: 'Victoire : Home', risque: true, victoire: true };
    if (p === 'exterieur') return { market: 'mk_1x2', pick: 'Victoire : Away', risque: true, victoire: true };
    return { erreur: T('e_victoire') };
  }
  if (m === 'double chance') {
    const dc = { '1x': 'X1', 'x1': 'X1', 'x2': 'X2', '2x': 'X2', '12': '12' }[p.replace(/\s/g, '')];
    if (dc) return { market: 'mk_double_chance', pick: 'Double chance : ' + dc, risque: false };
    return { erreur: T('e_dc') };
  }
  if (m === 'les 2 equipes marquent' || m === 'les deux equipes marquent') {
    if (p === 'oui') return { market: 'mk_btts', pick: 'Les deux équipes marquent : Oui', risque: true };
    if (p === 'non') return { market: 'mk_btts', pick: 'Les deux équipes marquent : Non', risque: true };
    return { erreur: T('e_btts') };
  }
  if (m === 'total buts') {
    if (!autorise({ plus: [0.5, 1.5, 2.5, 3.5], moins: [1.5, 2.5, 3.5, 4.5] }))
      return { erreur: T('e_total') };
    return { market: 'mk_total_buts', pick: libSeuil(), risque: plus ? nb >= 2.5 : nb <= 2.5 };
  }
  if (m === 'buts domicile' || m === 'buts exterieur') {
    if (!autorise({ plus: [0.5, 1.5], moins: [1.5, 2.5, 3.5] }))
      return { erreur: T('e_buts', { m: marche.trim() }) };
    const dom = m === 'buts domicile';
    return { market: dom ? 'mk_total_domicile' : 'mk_total_exterieur', pick: (dom ? 'Domicile : ' : 'Extérieur : ') + libSeuil(), risque: false };
  }
  return { erreur: T('e_marche', { m: String(marche).trim() }) };
}

// Date « JJ/MM » -> AAAA-MM-JJ, l'année la plus proche d'aujourd'hui (décembre -> janvier passe à l'année suivante).
function dateDepuisJJMM(jjmm, aujourdhuiIso) {
  const m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(String(jjmm || '').trim());
  if (!m) return null;
  const j = Number(m[1]), mo = Number(m[2]);
  if (j < 1 || j > 31 || mo < 1 || mo > 12) return null;
  let an = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : Number(aujourdhuiIso.slice(0, 4));
  const iso = (a) => `${a}-${String(mo).padStart(2, '0')}-${String(j).padStart(2, '0')}`;
  if (!m[3]) {
    const auj = Date.parse(aujourdhuiIso + 'T00:00:00Z');
    let best = an;
    for (const a of [an - 1, an, an + 1]) if (Math.abs(Date.parse(iso(a) + 'T00:00:00Z') - auj) < Math.abs(Date.parse(iso(best) + 'T00:00:00Z') - auj)) best = a;
    an = best;
  }
  const d = new Date(iso(an) + 'T00:00:00Z');
  return d.getUTCDate() === j ? iso(an) : null;
}

/**
 * Lit le texte collé. Renvoie { fiches: [...], erreurs: [...] } ; chaque fiche :
 * { titre, date, palier, coteAnnoncee, lignes: [{ n, brut, domicile, exterieur, heure, championnat, marche, prono,
 *   cote, market, pick, risque, victoire, erreurs: [] }], erreurs: [], avertissements: [] }
 */
function lireMessage(texte, aujourdhuiIso, lang) {
  const T = trad(lang);
  const fiches = [], erreurs = [];
  let cur = null;
  String(texte || '').replace(/\r/g, '').split('\n').forEach((brutLigne, i) => {
    const ligne = brutLigne.trim(), n = i + 1;
    if (!ligne) return;
    // 22/12 : « FICHE JJ/MM · PALIER 1|2 » (foot) ou « FICHE JJ/MM · BASKET » (basket).
    const tete = /^fiche\s+(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*[·•\-–—|:]*\s*(?:palier\s*(\d)|(basket(?:ball)?))\s*$/i.exec(ligne);
    if (tete) {
      const basket = !!tete[3];
      const date = dateDepuisJJMM(tete[1], aujourdhuiIso), palier = basket ? 'B' : Number(tete[2]);
      cur = { titre: ligne, date, palier, sport: basket ? 'basket' : 'foot', coteAnnoncee: null, lignes: [], erreurs: [], avertissements: [] };
      if (!date) cur.erreurs.push(T('e_date', { n, d: tete[1] }));
      if (!basket && !PALIERS[palier]) cur.erreurs.push(T('e_palier', { n, p: palier }));
      fiches.push(cur);
      return;
    }
    const tot = /^cote\s+totale\s*:?\s*([\d.,]+)\s*$/i.exec(ligne);
    if (tot) {
      if (cur) cur.coteAnnoncee = Number(tot[1].replace(',', '.'));
      cur = cur && cur.lignes.length ? Object.assign(cur, { ferme: true }) : cur;
      return;
    }
    if (!cur || cur.ferme || !ligne.includes('|')) {
      // Texte hors d'une fiche, ou ligne SANS « | » (explications de Muse) : ignoré, jamais lu comme un match.
      if (!cur && ligne.includes('|')) erreurs.push(T('e_avant_fiche', { n }));
      return;
    }
    const parts = ligne.split('|').map(x => x.trim());
    const l = { n, brut: ligne, erreurs: [] };
    cur.lignes.push(l);
    if (parts.length !== 5 && parts.length !== 6) { l.erreurs.push(T('e_parties', { n, k: parts.length })); return; }
    const [match, heure, champ, marche, prono, coteTxt] = parts;
    const eq = match.split(/\s+[-–—]\s+/);
    if (eq.length !== 2 || !eq[0] || !eq[1]) l.erreurs.push(T('e_equipes', { n }));
    else { l.domicile = eq[0].trim(); l.exterieur = eq[1].trim(); }
    const h = /^(\d{1,2})[:hH](\d{2})$/.exec(heure);
    if (!h || Number(h[1]) > 23 || Number(h[2]) > 59) l.erreurs.push(T('e_heure', { n, h: heure }));
    else {
      l.heure = `${String(h[1]).padStart(2, '0')}:${h[2]}`;
      l.avant7 = Number(h[1]) * 60 + Number(h[2]) < HEURE_MIN;
    }
    l.championnat = champ;
    l.marche = marche; l.prono = prono;
    const pari = convertirPari(marche, prono, lang, cur.sport);
    if (pari.erreur) l.erreurs.push(T('ligne', { n }) + ' : ' + pari.erreur);
    else Object.assign(l, pari);
    if (coteTxt != null && coteTxt !== '') {
      // Cote donnée par Muse (ancien format) : gardée comme indication ; la cote du site passe avant.
      const cote = Number(String(coteTxt).replace(',', '.'));
      if (!/^\d+(?:[.,]\d{1,2})?$/.test(coteTxt) || !(cote > 1)) l.erreurs.push(T('e_cote', { n, c: coteTxt }));
      else l.coteMuse = cote;
    }
  });
  fiches.forEach(f => { f.lignes.forEach(l => { if (l.cote == null && l.coteMuse != null) l.cote = l.coteMuse; }); controlerRegles(f, lang); });
  // Un match une seule fois dans toutes les fiches collées (même texte d'équipes).
  const vus = new Map();
  fiches.forEach(f => f.lignes.forEach(l => {
    if (!l.domicile) return;
    const k = f.sport + '|' + normaliser(l.domicile) + '|' + normaliser(l.exterieur);
    if (vus.has(k)) l.erreurs.push(T('e_doublon', { n: l.n, m: l.domicile + ' — ' + l.exterieur, l: vus.get(k) }));
    else vus.set(k, l.n);
  }));
  if (!fiches.length) erreurs.push(T('e_aucune_fiche'));
  return { fiches, erreurs };
}

// ---------------------------------------------------------------------------
// 21/12 (James) : match DÉJÀ dans une autre fiche du jour -> même pronostic, autre pronostic
// compatible, ou pronostic CONTRAIRE (les deux ne peuvent jamais gagner ensemble).
// gagne() reprend les règles du règlement automatique (bot-settle-results evaluerLeg ; vérifié
// score par score dans tests/muse-fiche.test.js). null = pronostic inconnu (jamais deviné).
// ---------------------------------------------------------------------------
function gagne(market, pick, h, a) {
  const p = String(pick || ''), total = h + a;
  const seuil = /(Plus|Moins) de ([\d.]+) buts/i.exec(p);
  const cmp = (n) => { const s = parseFloat(seuil[2]); return /^plus$/i.test(seuil[1]) ? n > s : n < s; };
  switch (market) {
    case 'mk_1x2': { const c = p.replace('Victoire : ', '').trim(); const r = h > a ? 'Home' : h < a ? 'Away' : 'Draw'; return c === r; }
    case 'mk_double_chance': {
      const dc = { X1: ['Home', 'Draw'], '12': ['Home', 'Away'], X2: ['Draw', 'Away'] }[p.replace('Double chance : ', '').trim()];
      if (!dc) return null; return dc.includes(h > a ? 'Home' : h < a ? 'Away' : 'Draw');
    }
    case 'mk_btts': { const oui = /:\s*Oui$/i.test(p), non = /:\s*Non$/i.test(p); if (!oui && !non) return null; return (h > 0 && a > 0) === oui; }
    case 'mk_total_buts': return seuil ? cmp(total) : null;
    case 'mk_total_domicile': return seuil ? cmp(h) : null;
    case 'mk_total_exterieur': return seuil ? cmp(a) : null;
    case 'mk_score_exact': case 'mk_score': { const m = /(\d+)\s*[:\-]\s*(\d+)/.exec(p); return m ? (h === Number(m[1]) && a === Number(m[2])) : null; }
    // 22/12 : basket (aucun match nul ; seuils en points).
    case 'mk_basket_1x2': { if (h === a) return null; const c = p.replace('Victoire : ', '').trim(); return c === (h > a ? 'Home' : 'Away'); }
    case 'mk_basket_total': case 'mk_basket_total_domicile': case 'mk_basket_total_exterieur': {
      const m = /(Plus|Moins) de ([\d.]+) points/i.exec(p); if (!m) return null;
      const n = market === 'mk_basket_total' ? total : market === 'mk_basket_total_domicile' ? h : a, s = parseFloat(m[2]);
      return /^plus$/i.test(m[1]) ? n > s : n < s;
    }
    default: return null;
  }
}
// 'meme' | 'contraire' | 'autre' (compatible ou inconnu).
function comparerPronos(x, y) {
  if (x.market === y.market && String(x.pick) === String(y.pick)) return 'meme';
  let connu = true;
  // 22/12 : basket -> scores de 40 à 170 points (jamais de nul) ; foot -> 0 à 9 buts.
  const basket = /^mk_basket/.test(x.market) || /^mk_basket/.test(y.market);
  if (basket && /^mk_basket/.test(x.market) !== /^mk_basket/.test(y.market)) return 'autre';
  const [lo, hi] = basket ? [40, 170] : [0, 9];
  for (let h = lo; h <= hi; h++) for (let a = lo; a <= hi; a++) {
    if (basket && h === a) continue;
    const g1 = gagne(x.market, x.pick, h, a), g2 = gagne(y.market, y.pick, h, a);
    if (g1 == null || g2 == null) connu = false;
    else if (g1 && g2) return 'autre';
  }
  return connu ? 'contraire' : 'autre';
}
// Nom lisible (admin) d'une fiche à partir de son code : « fiche AUTO palier 1 », « fiche MUSE palier 2 »…
// 28/12 : botType (colonne bot_type) = VRAI palier d'une fiche du bot ; le suffixe -P2 du code n'est qu'un compteur
// (fiche palier 3 codée « …-R1-P2 » le 23/12). Sans botType : palier lu dans le code (-R1-P2 -> 2, -R1-P3 -> 3).
function nomFiche(code, lang, botType) {
  const T = trad(lang), c = String(code || '');
  const origine = /^BOT/.test(c) ? 'AUTO' : /^MUSE/.test(c) ? 'MUSE' : 'MAN';
  const pb = /^foot_p([123])$/.exec(String(botType || '')), pc = /-R1-P(\d)/.exec(c);
  const type = /-BASKET-/.test(c) ? T('t_basket') : /-EXACT/.test(c) ? T('t_exact') : pb ? T('t_palier', { p: Number(pb[1]) }) : pc ? T('t_palier', { p: Number(pc[1]) }) : /-R1(?:-|$)/.test(c) ? T('t_palier', { p: 1 }) : /-R2/.test(c) ? T('t_grosse') : '';
  return T('fiche', { o: origine }) + (type ? ' ' + type : '');
}
const LIB_PICK = (pick) => String(pick || '').replace(/^Victoire : Home$/, 'Victoire : Domicile').replace(/^Victoire : Away$/, 'Victoire : Extérieur');
// Messages pour une ligne dont le match est déjà dans d'autres fiches. autres = [{ code, market, pick, published }].
function messagesDejaPublie(l, autres, lang) {
  const T = trad(lang);
  return (autres || []).map(o => {
    const nom = nomFiche(o.code, lang, o.bot_type) + (o.published === false ? T('cachee') : '');
    const r = l.market ? comparerPronos(l, o) : 'autre';
    if (r === 'meme') return { niveau: 'orange', type: 'meme', texte: T('m_meme', { nom }) };
    if (r === 'contraire') return { niveau: 'rouge', type: 'contraire', texte: T('m_contraire', { nom, pick: LIB_PICK(o.pickAffiche || o.pick) }) };
    return { niveau: 'orange', type: 'autre', texte: T('m_autre', { nom, pick: LIB_PICK(o.pickAffiche || o.pick) }) };
  });
}

// Avertissements d'une ligne (jamais bloquants ; l'admin décide). Dépend de la cote retenue.
function avertissementsLigne(l, cote, lang) {
  const T = trad(lang);
  const a = [];
  // 22/12 (James) : basket de Muse sans aucune limite -> seulement le repère « faute de frappe ».
  if (/^mk_basket/.test(l.market || '')) { if (cote != null && cote > COTE_INHABITUELLE + 1e-9) a.push(T('a_inhab', { c: cote.toFixed(2) })); return a; }
  if (cote != null && cote < COTE_MIN - 1e-9) a.push(T('a_sous', { c: cote.toFixed(2) }));
  if (l.market === 'mk_total_exterieur') a.push(T('a_butsext'));
  if (l.market === 'mk_1x2' && /Away$/.test(l.pick || '') && cote != null && cote > COTE_MAX_VICTOIRE_EXT + 1e-9)
    a.push(T('a_victext', { c: cote.toFixed(2) }));
  if (l.avant7) a.push(T('a_avant7', { h: l.heure }));
  if (cote != null && cote > COTE_INHABITUELLE + 1e-9) a.push(T('a_inhab', { c: cote.toFixed(2) }));
  return a;
}
// Avertissements d'une fiche, calculés sur les lignes GARDÉES (non retirées) avec leurs cotes.
// Aucune limite du nombre de matchs (James 21/12). Renvoie { coteTotale, avertissements }.
function avertissementsFiche(palier, actives, lang) {
  const T = trad(lang);
  const a = [], P = PALIERS[palier];
  const cotes = actives.map(x => x.cote);
  const coteTotale = actives.length && cotes.every(c => c > 1) ? Math.round(cotes.reduce((m, c) => m * c, 1) * 100) / 100 : null;
  const risques = actives.filter(x => x.l.risque).length, victoires = actives.filter(x => x.l.victoire).length, nb = actives.length;
  if (palier === 1 && nb >= 3 && risques) a.push(T('a_p1_surs'));
  if (palier === 1 && nb === 2 && risques > 1) a.push(T('a_p1_duo'));
  if (palier === 2 && victoires > 1) a.push(T('a_p2_vict', { n: victoires }));
  if (palier === 2 && risques > 2) a.push(T('a_p2_risk', { n: risques }));
  if (P && coteTotale != null && (coteTotale < P.coteMin - 1e-9 || coteTotale > P.coteMax + 1e-9))
    a.push(T('a_hors', { c: coteTotale.toFixed(2), a: P.coteMin.toFixed(2), b: P.coteMax.toFixed(2), p: palier }));
  return { coteTotale, avertissements: a };
}
// Compatibilité : calcule la cote totale et les avertissements de la fiche entière (toutes lignes lisibles).
function controlerRegles(f, lang) {
  const act = f.lignes.filter(l => l.market).map(l => ({ l, cote: l.cote }));
  const r = avertissementsFiche(f.palier, act, lang);
  f.coteTotale = r.coteTotale;
  f.avertissementsRegles = r.avertissements;
}

// ---------------------------------------------------------------------------
// Rapprochement avec la liste des matchs du jour (payload API-Sports).
// ---------------------------------------------------------------------------
const MOTS_VIDES = new Set(['fc', 'cf', 'afc', 'sc', 'ac', 'as', 'cd', 'ud', 'sd', 'rc', 'fk', 'sk', 'if', 'bk', 'club', 'de', 'la', 'le', 'the', 'calcio', 'ssc', 'us', 'cp', 'ca', 'sv', 'vfb', 'vfl', 'tsg', 'bsc', '1.']);
const ALIAS = { 'man utd': 'manchester united', 'man united': 'manchester united', 'man city': 'manchester city', 'psg': 'paris saint germain',
  'spurs': 'tottenham', 'inter': 'inter milan', 'atletico': 'atletico madrid', 'bayern': 'bayern munchen', 'bayern munich': 'bayern munchen',
  'wolves': 'wolverhampton', 'newcastle utd': 'newcastle', 'nottm forest': 'nottingham forest', 'leverkusen': 'bayer leverkusen' };
function cleEquipe(nom) {
  let s = normaliser(nom).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (ALIAS[s]) s = ALIAS[s];
  return s.split(' ').filter(m => m && !MOTS_VIDES.has(m)).join(' ') || s;
}
function bigrammes(s) { const b = new Map(); const t = ' ' + s + ' '; for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); b.set(k, (b.get(k) || 0) + 1); } return b; }
function ressemblance(a, b) {
  const x = cleEquipe(a), y = cleEquipe(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if ((x.length >= 4 && y.startsWith(x)) || (y.length >= 4 && x.startsWith(y))) return 0.9;
  const A = bigrammes(x), B = bigrammes(y); let inter = 0, na = 0, nb = 0;
  A.forEach(v => { na += v; }); B.forEach(v => { nb += v; });
  A.forEach((v, k) => { inter += Math.min(v, B.get(k) || 0); });
  return (2 * inter) / (na + nb);
}

/**
 * Cherche le match de la ligne dans la liste. heureMatch(fx) renvoie « HH:MM » (heure d'Haïti) du match.
 * Renvoie { statut: 'trouve'|'choix'|'inverse'|'introuvable', fixture?, candidats?: [{ fixture, score }] }.
 */
function rapprocher(ligne, fixtures, heureMatch) {
  if (!ligne.domicile || !Array.isArray(fixtures)) return { statut: 'introuvable', candidats: [] };
  const min = h => { const m = /^(\d{2}):(\d{2})$/.exec(h || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const hL = min(ligne.heure);
  const notes = fixtures.map(fx => {
    const dom = fx.teams && fx.teams.home && fx.teams.home.name, ext = fx.teams && fx.teams.away && fx.teams.away.name;
    const direct = (ressemblance(ligne.domicile, dom) + ressemblance(ligne.exterieur, ext)) / 2;
    const inverse = (ressemblance(ligne.domicile, ext) + ressemblance(ligne.exterieur, dom)) / 2;
    const hM = min(heureMatch(fx));
    const ecartH = hL != null && hM != null ? Math.abs(hL - hM) : null;
    return { fixture: fx, score: direct, inverse, ecartH, minDir: Math.min(ressemblance(ligne.domicile, dom), ressemblance(ligne.exterieur, ext)) };
  });
  const tri = notes.slice().sort((a, b) => b.score - a.score);
  const top = tri[0];
  if (top && top.score >= 0.92 && top.minDir >= 0.8 && (top.ecartH == null || top.ecartH <= 20)
      && !(tri[1] && tri[1].score >= top.score - 0.05 && tri[1].minDir >= 0.8)) return { statut: 'trouve', fixture: top.fixture, ecartH: top.ecartH };
  const inv = notes.slice().sort((a, b) => b.inverse - a.inverse)[0];
  if (inv && inv.inverse >= 0.92 && inv.inverse > (top ? top.score : 0)) return { statut: 'inverse', fixture: inv.fixture };
  const candidats = tri.filter(x => x.score >= 0.5 && x.minDir >= 0.35).slice(0, 3).map(x => ({ fixture: x.fixture, score: Math.round(x.score * 100) / 100, ecartH: x.ecartH }));
  return candidats.length ? { statut: 'choix', candidats } : { statut: 'introuvable', candidats: [] };
}

// Cote du même pari chez le bookmaker du cache (odds:<id>, bookmakers[0]) ; null si inconnue.
function coteConnue(oddsPayload, market, pick) {
  const bets = oddsPayload && oddsPayload.bookmakers && oddsPayload.bookmakers[0] && oddsPayload.bookmakers[0].bets;
  if (!Array.isArray(bets)) return null;
  const val = (id, v) => { const b = bets.find(x => Number(x.id) === id); const o = b && (b.values || []).find(x => String(x.value) === v); return o ? Number(o.odd) : null; };
  const s = /(Plus|Moins) de ([\d.]+) buts/.exec(pick || '');
  const ou = s ? (s[1] === 'Plus' ? 'Over ' : 'Under ') + s[2] : null;
  switch (market) {
    case 'mk_1x2': return val(1, /Home$/.test(pick) ? 'Home' : 'Away');
    case 'mk_double_chance': return val(12, { 'Double chance : X1': 'Home/Draw', 'Double chance : 12': 'Home/Away', 'Double chance : X2': 'Draw/Away' }[pick]);
    case 'mk_btts': return val(8, /Non$/.test(pick) ? 'No' : 'Yes');
    case 'mk_total_buts': return ou ? val(5, ou) : null;
    case 'mk_total_domicile': return ou ? val(16, ou) : null;
    case 'mk_total_exterieur': return ou ? val(17, ou) : null;
    default: return null;
  }
}

// 22/12 : cote basket du site. API-Sports (odds:<id>) : 2 Home/Away, 4 Over/Under, 28/29 points d'une équipe (prolongations
// comprises). NBA sans cote API-Sports : The Odds API (oddsapi-odds:<date>), match retrouvé par les noms des deux équipes.
// 28/12 : liste de matchs basket construite depuis le cache The Odds API du jour (même format et mêmes numéros que le bot).
function matchsDepuisOddsApi(evenements) {
  if (!Array.isArray(evenements)) return null;
  const { oddsApiIdVersEntier } = require('./id-source.js');
  const out = [];
  evenements.forEach(ev => {
    const id = ev && oddsApiIdVersEntier(ev.id);
    if (id == null || !ev.commence_time || !ev.home_team || !ev.away_team) return;
    out.push({ id, date: ev.commence_time, status: { short: 'NS' }, teams: { home: { name: ev.home_team, id: null }, away: { name: ev.away_team, id: null } },
      league: { name: 'NBA' }, country: { name: 'USA' } });
  });
  return out.length ? out : null;
}
function coteConnueBasket(oddsPayload, oddsApiJour, match, market, pick) {
  const s = /(Plus|Moins) de ([\d.]+) points/.exec(pick || '');
  const bets = oddsPayload && oddsPayload.bookmakers && oddsPayload.bookmakers[0] && oddsPayload.bookmakers[0].bets;
  if (Array.isArray(bets)) {
    const val = (id, v) => { const b = bets.find(x => Number(x.id) === id); const o = b && (b.values || []).find(x => String(x.value) === v); return o && Number(o.odd) > 1 ? Number(o.odd) : null; };
    const ou = s ? (s[1] === 'Plus' ? 'Over ' : 'Under ') + s[2] : null;
    let c = null;
    if (market === 'mk_basket_1x2') c = val(2, /Home$/.test(pick) ? 'Home' : 'Away');
    else if (market === 'mk_basket_total') c = ou ? val(4, ou) : null;
    else if (market === 'mk_basket_total_domicile') c = ou ? val(28, ou) : null;
    else if (market === 'mk_basket_total_exterieur') c = ou ? val(29, ou) : null;
    if (c != null) return c;
  }
  if (!Array.isArray(oddsApiJour) || !match) return null;
  const ev = oddsApiJour.find(e => e && ressemblance(e.home_team, match.domicile) >= 0.92 && ressemblance(e.away_team, match.exterieur) >= 0.92);
  if (!ev) return null;
  for (const bk of ev.bookmakers || []) {
    for (const mk of bk.markets || []) {
      if (market === 'mk_basket_1x2' && mk.key === 'h2h') {
        const nom = /Home$/.test(pick) ? ev.home_team : ev.away_team;
        const o = (mk.outcomes || []).find(x => x.name === nom); if (o && Number(o.price) > 1) return Number(o.price);
      }
      if (market === 'mk_basket_total' && mk.key === 'totals' && s) {
        const o = (mk.outcomes || []).find(x => x.name === (s[1] === 'Plus' ? 'Over' : 'Under') && Number(x.point) === Number(s[2]));
        if (o && Number(o.price) > 1) return Number(o.price);
      }
    }
  }
  return null;
}

/**
 * 23/12 (James) : match collé avec domicile et extérieur INVERSÉS par rapport à la liste (le bon match est reconnu).
 * Le même pari, écrit dans le sens du vrai match : 1 <-> 2, X1 <-> X2, Domicile <-> Extérieur (buts/points d'une
 * équipe changent de côté) ; total du match, les deux équipes marquent et 12 ne changent pas.
 * PRÉCAUTION : ne jamais garder l'ancien pronostic avec le match retourné (ce serait le pari CONTRAIRE).
 * Renvoie { market, pick, change } ou null si le pari n'est pas reconnu.
 */
function inverserPari(market, pick) {
  if (!market || !pick) return null;
  const p = String(pick);
  const echange = { Home: 'Away', Away: 'Home' };
  if (market === 'mk_1x2' || market === 'mk_basket_1x2') {
    const m = /^Victoire : (Home|Away)$/.exec(p);
    return m ? { market, pick: 'Victoire : ' + echange[m[1]], change: true } : null;
  }
  if (market === 'mk_double_chance') {
    const v = { X1: 'X2', X2: 'X1', '12': '12' }[p.replace('Double chance : ', '').trim()];
    return v ? { market, pick: 'Double chance : ' + v, change: v !== '12' } : null;
  }
  const cotes = { mk_total_domicile: 'mk_total_exterieur', mk_total_exterieur: 'mk_total_domicile',
    mk_basket_total_domicile: 'mk_basket_total_exterieur', mk_basket_total_exterieur: 'mk_basket_total_domicile' };
  if (cotes[market]) {
    const m = /^(Domicile|Extérieur) : (.+)$/.exec(p);
    if (!m) return null;
    return { market: cotes[market], pick: (m[1] === 'Domicile' ? 'Extérieur' : 'Domicile') + ' : ' + m[2], change: true };
  }
  if (['mk_total_buts', 'mk_btts', 'mk_basket_total'].includes(market)) return { market, pick: p, change: false };
  return null;
}

/**
 * 25/12 (James) : même match déjà dans une fiche du jour, reconnu aussi SANS numéro de match (API suspendue,
 * match introuvable) : par les noms des deux équipes, dans un sens ou dans l'autre.
 * Renvoie 'direct' | 'inverse' | null. label = « Domicile — Extérieur » (format des fiches).
 */
const SEUIL_MEME_EQUIPE = 0.85;
function sensMemeMatch(dom, ext, label) {
  const parts = String(label || '').split(/\s+[—–-]\s+/);
  if (!dom || !ext || parts.length !== 2) return null;
  const d = Math.min(ressemblance(dom, parts[0]), ressemblance(ext, parts[1]));
  const i = Math.min(ressemblance(dom, parts[1]), ressemblance(ext, parts[0]));
  if (d >= SEUIL_MEME_EQUIPE && d >= i) return 'direct';
  if (i >= SEUIL_MEME_EQUIPE) return 'inverse';
  return null;
}
/**
 * Fiches du jour (même sport) qui contiennent le match de la ligne : par numéro de match si la ligne en a un,
 * sinon par les noms. Le pari trouvé est remis DANS LE SENS DE LA LIGNE (match inversé -> pari converti),
 * pour que « même » / « contraire » soit juste. legs = [{ code, published, fixture_id, match_label, market, pick }].
 */
function autresFichesMemeMatch(l, legs, matchId) {
  const out = [];
  (legs || []).forEach(o => {
    let sens = null;
    if (matchId != null && o.fixture_id != null && Number(o.fixture_id) === Number(matchId)) {
      sens = l.match && o.match_label && o.match_label !== l.match.label && sensMemeMatch(l.match.domicile, l.match.exterieur, o.match_label) === 'inverse' ? 'inverse' : 'direct';
      if (l.statut === 'inverse') sens = sens === 'direct' ? 'inverse' : 'direct';   // la ligne est écrite dans l'autre sens que le match
    } else sens = sensMemeMatch(l.domicile, l.exterieur, o.match_label);
    if (!sens) return;
    let market = o.market, pick = o.pick;
    if (sens === 'inverse') { const c = inverserPari(o.market, o.pick); if (c) { market = c.market; pick = c.pick; } else { market = 'mk_inconnu'; } }
    out.push({ code: o.code, published: o.published, bot_type: o.bot_type, market, pick, pickAffiche: o.pick });
  });
  return out;
}

module.exports = { matchsDepuisOddsApi, inverserPari, sensMemeMatch, autresFichesMemeMatch, coteConnueBasket, convertirPariBasket, trad, TEXTES, gagne, comparerPronos, nomFiche, messagesDejaPublie, lireMessage, convertirPari, dateDepuisJJMM, controlerRegles, avertissementsLigne, avertissementsFiche, coteApprox, COTES_APPROX, coteApproxBasket, cleApproxBasket, COTES_APPROX_BASKET, rapprocher, ressemblance, coteConnue, normaliser, PALIERS };
