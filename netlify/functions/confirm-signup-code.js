/* ============================================================
   VIP BETCOTE — confirm-signup-code
   ------------------------------------------------------------
   Version SANS dépendance npm — parle directement à l'API REST
   de Supabase via fetch. Même correctif que request-signup-code.js.

   CORRIGÉ (04/09, faille de sécurité réelle signalée par un audit
   externe — checkvibe.dev — et confirmée en base : Supabase confirme
   l'email de tout compte en 30-80ms à la création, bien avant que la
   personne ait pu recevoir/taper ce code. Rien ne marquait
   auparavant, de façon DURABLE, qu'un compte avait réellement
   complété cette vérification — signup_codes.consumed=true ne
   prouvait que la validité du code, jamais un état persistant sur le
   compte lui-même) : après validation réussie, ce fichier marque
   désormais profiles.email_verified=true pour ce compte, via la clé
   service_role (jamais modifiable par le frontend/l'utilisateur —
   voir la policy RLS "profil modifiable par proprietaire", qui
   verrouille explicitement cette colonne). Les actions sensibles
   (créer un paiement, donc s'abonner) exigent désormais cette colonne
   à true côté base — pas seulement un écran qu'on peut contourner en
   appelant l'API Supabase directement avec la clé anon publique.

   Variables d'environnement : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
   ============================================================ */

const crypto = require('crypto');

const MAX_ATTEMPTS = 5;

function hashCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function sbHeaders() {
  return {
    'Content-Type': 'application/json',
    apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
    Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY
  };
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'method_not_allowed' }) };
  }

  let email, code;
  try {
    const body = JSON.parse(event.body || '{}');
    email = (body.email || '').trim().toLowerCase();
    code = String(body.code || '').trim();
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'bad_request' }) };
  }

  if (!email || !/^\d{6}$/.test(code)) {
    return { statusCode: 400, body: JSON.stringify({ error: 'code_invalide' }) };
  }

  // Defensif : un '/' en trop en fin de SUPABASE_URL (variable
  // d'environnement recopiee/rechangee) provoque sinon une double barre
  // oblique dans le chemin et une erreur PostgREST 'PGRST125 Invalid
  // path specified in request URL' — on la retire systematiquement.
  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const base = supabaseUrl + '/rest/v1';

  try {
    // 14/12 (#9, point 8e, James : « coder ») : TOUT code encore valide de l'adresse est accepté, pas seulement le
    // dernier envoyé (cas jeanbernald652 : 5 codes, 8 refus — il tapait un code reçu plus tôt). Inchangé : un code vit
    // 10 min, 60 s entre deux envois, 5 codes max / 15 min (request-signup-code.js). Essais ratés : 5 par code valide
    // (comme avant), comptés ENSEMBLE sur tous les codes valides de l'adresse ; un essai raté est noté sur le plus récent.
    const getResp = await fetch(
      base + '/signup_codes?select=id,code_hash,expires_at,attempts,consumed' +
      '&email=eq.' + encodeURIComponent(email) + '&consumed=eq.false' +
      '&order=created_at.desc&limit=10',
      { headers: sbHeaders() }
    );

    const rows = getResp.ok ? await getResp.json() : [];
    if (!rows.length) {
      return { statusCode: 400, body: JSON.stringify({ error: 'code_invalide' }) };
    }

    const maintenant = Date.now();
    const valides = rows.filter(r => new Date(r.expires_at).getTime() >= maintenant);   // déjà du plus récent au plus ancien
    if (!valides.length) {
      return { statusCode: 400, body: JSON.stringify({ error: 'code_expire' }) };
    }

    const essais = valides.reduce((s, r) => s + (Number(r.attempts) || 0), 0);
    if (essais >= MAX_ATTEMPTS * valides.length) {
      return { statusCode: 429, body: JSON.stringify({ error: 'trop_de_tentatives' }) };
    }

    const h = hashCode(code);
    const row = valides.find(r => r.code_hash === h);
    if (!row) {
      // On compte la tentative ratee (sur le code le plus recent), sans jamais reveler la difference
      // entre "code inconnu" et "code expire" au-dela de ces deux cas.
      const dernier = valides[0];
      await fetch(base + '/signup_codes?id=eq.' + dernier.id, {
        method: 'PATCH',
        headers: { ...sbHeaders(), Prefer: 'return=minimal' },
        body: JSON.stringify({ attempts: (Number(dernier.attempts) || 0) + 1 })
      });
      return { statusCode: 400, body: JSON.stringify({ error: 'code_invalide' }) };
    }

    // Code bon : TOUS les codes non utilisés de l'adresse sont marqués utilisés (aucun ne peut resservir).
    await fetch(base + '/signup_codes?email=eq.' + encodeURIComponent(email) + '&consumed=eq.false', {
      method: 'PATCH',
      headers: { ...sbHeaders(), Prefer: 'return=minimal' },
      body: JSON.stringify({ consumed: true })
    });

    // AJOUTÉ (04/09) : marque le compte comme réellement vérifié, côté
    // serveur, via service_role — jamais possible depuis le frontend
    // (RLS bloque explicitement cette colonne pour l'utilisateur lui-
    // même). Non bloquant si le profil n'existe pas encore à cet
    // instant précis (ordre d'appel jamais garanti à 100% côté
    // frontend) : on retente une seconde fois après un court délai
    // plutôt que d'échouer silencieusement — sans jamais faire échouer
    // la réponse ok:true déjà légitimement gagnée par le bon code.
    async function marquerEmailVerifie() {
      const resp = await fetch(
        base + '/profiles?email=eq.' + encodeURIComponent(email),
        {
          method: 'PATCH',
          headers: { ...sbHeaders(), Prefer: 'return=representation' },
          body: JSON.stringify({ email_verified: true })
        }
      );
      if (!resp.ok) return false;
      const rows2 = await resp.json().catch(() => []);
      return Array.isArray(rows2) && rows2.length > 0;
    }
    try {
      const ok1 = await marquerEmailVerifie();
      if (!ok1) {
        // Le profil n'existe pas encore (trigger on_auth_user_created
        // pas tout à fait terminé) — une seule retentative après 1,5s
        // suffit largement, jamais bloquant pour la réponse au client.
        await new Promise(r => setTimeout(r, 1500));
        await marquerEmailVerifie();
      }
    } catch (e) {
      // Non bloquant : le code est réellement valide, la réponse ok:true
      // doit partir quoi qu'il arrive. Si ceci échoue durablement, le
      // compte reste email_verified=false et ne pourra pas s'abonner —
      // visible et corrigeable manuellement en admin plutôt qu'un faux
      // sentiment de sécurité si on ignorait l'erreur en silence total.
      console.error('[confirm-signup-code] marquerEmailVerifie a échoué:', e && e.message);
    }

    return { statusCode: 200, body: JSON.stringify({ ok: true }) };
  } catch (e) {
    return { statusCode: 500, body: JSON.stringify({ error: (e && e.message) || 'erreur_inconnue' }) };
  }
};
