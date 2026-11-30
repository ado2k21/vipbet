-- VIP BETCOTE — 30/11/2026 (James : « oui et lance-le ») — APPLIQUÉE le 30/11 via execute_sql, vérifiée.
-- Fausse alerte « 🚨⛔ Compte API suspendu (service B) » répétée toutes les 6 h alors qu'API-Sports
-- répondait de nouveau depuis le 29/11 21:01 (Haïti).
-- CAUSE : dans alert_check(), le « dernier passage OK » (v_ok_at) exigeait un passage SANS AUCUNE erreur.
-- Les passages basket du 29/11 22:00-22:45 avaient bien obtenu une réponse d'API-Sports, mais portaient
-- un message sans rapport avec l'API (« DIAGNOSTIC échec fiche : ... matchsDistincts=1 ») -> jamais
-- comptés comme OK -> la panne de 19:00-19:45 restait « en cours ».
-- CORRECTION (une seule condition) : un passage est OK s'il n'a AUCUNE erreur d'API (v_pattern :
-- suspendu, clé, limite, accès refusé...), même s'il contient un autre message.
-- Testé à blanc : basket SUSPENDU -> ok ; foot inchangé ; un vrai refus « suspended » ajouté dans une
-- transaction annulée est toujours détecté (SUSPENDU).
-- Idempotent : ne fait rien si la correction est déjà en place.
do $$
declare
  d text;
  ancien  text := 'max(ran_at) filter (where coalesce(jsonb_array_length(stats->''erreurs''),0) = 0)';
  nouveau text := 'max(ran_at) filter (where not coalesce((stats->''erreurs'')::text, '''') ~* v_pattern)';
begin
  select pg_get_functiondef(p.oid) into d
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'alert_check';
  if d is null then raise exception 'alert_check introuvable'; end if;
  if position(nouveau in d) > 0 then
    raise notice 'alert_check : correction deja en place, rien a faire';
    return;
  end if;
  if (length(d) - length(replace(d, ancien, ''))) / length(ancien) <> 1 then
    raise exception 'alert_check : condition a remplacer introuvable ou multiple';
  end if;
  execute replace(d, ancien, nouveau);
end $$;
