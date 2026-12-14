'use strict';
/* 14/12 (#9, point 9x) — plan 4 « VIP 12 MWA » (365 j) : règles de renouvellement et « à vie ».
   Le bloc de règles est lu tel quel dans app.js (aucune copie) et exécuté avec un état fictif.
   - ancien Lifetime (p4 confirmé SANS date de fin) : à vie, jamais renouvelable, jamais « fin de plan » ;
   - p4 VIP 12 MWA (avec date de fin) : expire, renouvelable 14 jours avant la fin, montée/descente comme les autres ;
   - libellés : >= 300 jours -> en mois (« VIP 12 MWA », « 12 mwa aksè »), sans durée -> texte fixe.
   Lancer : node tests/plan-12-mois.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');

const debut = src.indexOf('  const RENEW_SEUIL=');
const fin = src.indexOf('window.VB_estAVie=window.VB_isLifetime;');
assert.ok(debut > 0 && fin > debut, 'bloc des règles introuvable dans app.js');
const bloc = src.slice(debut, fin + 'window.VB_estAVie=window.VB_isLifetime;'.length);

const lab0 = src.indexOf('  window.VB_planLabel=pl=>{');
const lab1 = src.indexOf('  window.VB_allPlans=()=>PLANS;');
assert.ok(lab0 > 0 && lab1 > lab0, 'bloc des libellés introuvable');
const blocLib = src.slice(lab0, lab1);

const TR = { plan_name_days: 'VIP {n} JOU', plan_per_days: '{n} jou aksè', plan_name_months: 'VIP {n} MWA', plan_per_months: '{n} mwa aksè', pl4_name: 'VIP 12 MWA', pl4_per: '12 mwa aksè' };
const regles = new Function('window', 't', 'etat', 'let state=etat.s;' + bloc + '\n' + blocLib +
  '\nreturn { set: s => { state = s; }, enPeriodeDeFin, renouvellementPermis };');
const window = {};
const R = regles(window, k => TR[k] || k, { s: null });

const J = 86400000;
const p4 = (endDate, extra) => Object.assign({ paid: true, payStatus: 'confirmed', planId: 'p4', endDate }, extra || {});
const dans = j => new Date(Date.now() + j * J).toISOString();
let ok = 0;
const cas = (nom, f) => { f(); ok++; console.log('OK  ', nom); };

cas('ancien Lifetime (sans date de fin) : à vie, jamais renouvelable', () => {
  const st = p4(null); R.set(st);
  assert.strictEqual(window.VB_isLifetime(), true);
  assert.strictEqual(window.VB_estAVie(), true);
  assert.strictEqual(R.enPeriodeDeFin(st), false);
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p4'), { ok: false, raison: 'renew_err_lifetime' });
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p1'), { ok: false, raison: 'renew_err_lifetime' });
});
cas('VIP 12 MWA à 200 jours de la fin : pas à vie, renouvellement refusé (pas encore la période de fin)', () => {
  const st = p4(dans(200)); R.set(st);
  assert.strictEqual(window.VB_isLifetime(), false);
  assert.strictEqual(R.enPeriodeDeFin(st), false);
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p4'), { ok: false, raison: 'renew_err_encours' });
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p3'), { ok: false, raison: 'renew_err_inferieur' });
});
cas('VIP 12 MWA à 14 jours de la fin : renouvelable (et changement de plan permis)', () => {
  const st = p4(dans(13.5)); R.set(st);
  assert.strictEqual(R.enPeriodeDeFin(st), true);
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p4'), { ok: true });
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p2'), { ok: true });
});
cas('VIP 12 MWA à 15 jours : pas encore renouvelable', () => {
  const st = p4(dans(14.5)); R.set(st);
  assert.strictEqual(R.enPeriodeDeFin(st), false);
});
cas('VIP 12 MWA expiré : renouvelable, jamais « à vie »', () => {
  const st = p4(dans(-3)); R.set(st);
  assert.strictEqual(window.VB_isLifetime(), false);
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p4'), { ok: true });
});
cas('paiement en attente : toujours bloqué (inchangé)', () => {
  assert.deepStrictEqual(R.renouvellementPermis(p4(dans(5), { payStatus: 'pending' }), 'p4'), { ok: false, raison: 'renew_err_pending' });
});
cas('autres plans inchangés (p3 : 7 jours, montée vers p4 libre)', () => {
  const st = { paid: true, payStatus: 'confirmed', planId: 'p3', endDate: dans(20) }; R.set(st);
  assert.strictEqual(R.enPeriodeDeFin(st), false);
  assert.deepStrictEqual(R.renouvellementPermis(st, 'p4'), { ok: true });
  assert.strictEqual(R.enPeriodeDeFin(Object.assign({}, st, { endDate: dans(6.5) })), true);
});
cas('libellés : 365 j -> « VIP 12 MWA » / « 12 mwa aksè » ; 7 j et sans durée inchangés', () => {
  assert.strictEqual(window.VB_planLabel({ days: 365, nameKey: 'pl4_name' }), 'VIP 12 MWA');
  assert.strictEqual(window.VB_planPer({ days: 365, perKey: 'pl4_per' }), '12 mwa aksè');
  assert.strictEqual(window.VB_planLabel({ days: 7, nameKey: 'pl1_name' }), 'VIP 7 JOU');
  assert.strictEqual(window.VB_planPer({ days: 21, perKey: 'pl2_per' }), '21 jou aksè');
  assert.strictEqual(window.VB_planLabel({ days: null, nameKey: 'pl4_name' }), 'VIP 12 MWA');
  assert.strictEqual(window.VB_moisPlan({ days: 30 }), null);
  assert.strictEqual(window.VB_moisPlan({ days: 365 }), 12);
});

/* 14/12 : admin › Plans — une durée vide demande une confirmation spéciale
   (accès à vie), une durée de 0 est refusée, 365 passe normalement. On
   exécute le VRAI gestionnaire du bouton « Enregistrer », extrait d'app.js. */
const AIG = "document.getElementById('admPlanSave').addEventListener('click',function(){";
const debutH = src.indexOf(AIG);
const finH = src.indexOf('\n    });', debutH);
assert.ok(debutH > 0 && finH > debutH, 'gestionnaire admPlanSave introuvable');
const corpsH = src.slice(debutH + AIG.length, finH);
function enregistrer(prix, jours) {
  const champs = { admPlanPrice: { value: String(prix) }, admPlanPriceBefore: { value: '' }, admPlanDays: { value: jours }, admPlanErr: { style: {}, textContent: '' } };
  const vu = { question: null, sauve: null };
  const fn = new Function('document', 't', 'demanderConfirmation', 'sauvegarderPlan', 'p', corpsH);
  fn.call({}, { getElementById: id => champs[id] }, k => k,
    (btn, q, go) => { vu.question = q; go(); }, (pl, pr, j) => { vu.sauve = j; }, { id: 'p4' });
  vu.erreur = champs.admPlanErr.style.display === 'block' ? champs.admPlanErr.textContent : null;
  return vu;
}
cas('admin Plans : 365 jours -> confirmation normale, 365 enregistré', () => {
  const r = enregistrer(2500, '365');
  assert.strictEqual(r.erreur, null); assert.strictEqual(r.question, 'adm_confirm_q_plan_save'); assert.strictEqual(r.sauve, 365);
});
cas('admin Plans : durée vide -> avertissement « accès à vie »', () => {
  const r = enregistrer(2500, '');
  assert.strictEqual(r.question, 'adm_confirm_q_plan_vide'); assert.strictEqual(r.sauve, null);
});
cas('admin Plans : durée 0 refusée (serait traitée comme à vie)', () => {
  const r = enregistrer(2500, '0');
  assert.strictEqual(r.erreur, 'adm_plans_err_days'); assert.strictEqual(r.question, null);
});

console.log(`\n${ok} cas OK`);
