-- VIP BETCOTE — 02/12/2026 — À APPLIQUER SEULEMENT AVEC L'ACCORD DE JAMES (pas encore appliquée).
-- Va avec la règle « fiche basket reportée à 13h » (bot-generate-tickets-basket-background.js) :
-- quand, à 19h la veille, il y a des matchs NBA mais pas encore leurs cotes, la fiche basket n'est
-- PAS créée le soir ; elle est créée le lendemain entre 13h et 16h (heure d'Haïti).
-- Sans cette correction, alert_check() signalerait « Aucune publication (B) » à tort : dès 20h30 la
-- veille, puis de 6h00 à 13h le jour même.
-- CORRECTION (une seule insertion, section 3 « Publications manquantes », basket seulement) : pas
-- d'alerte si le bot a journalisé « reporte13h = cette date » dans les 30 dernières heures, et
-- seulement jusqu'à 16h30 le jour même (essais 13h-16h). Après 16h30, s'il n'y a toujours rien, l'alerte part comme
-- avant. Foot : inchangé. Autres alertes : inchangées.
-- Idempotent : ne fait rien si la correction est déjà en place.
do $$
declare
  d text;
  ancre   text := E'      detail := ''Aucune publication ('' || v_svc || '') pour le '' || to_char(v_cible,''DD/MM'') || ''.'';\n';
  ajout   text := E'      -- 02/12 : fiche basket volontairement reportee a 13h (cotes NBA pas encore publiees la veille)\n'
               || E'      if v_nb = 0 and v_bot = ''basket'' and (v_cible > v_today or v_heure < 16.5)\n'
               || E'         and exists (select 1 from bot_run_log_prod where bot = ''basket'' and ran_at > now() - interval ''30 hours''\n'
               || E'                       and stats->>''reporte13h'' = to_char(v_cible, ''YYYY-MM-DD'')) then\n'
               || E'        v_nb := -1; probleme := false;\n'
               || E'        infos := infos || jsonb_build_object(''reporte_13h'', true);\n'
               || E'        detail := ''Fiche basket du '' || to_char(v_cible,''DD/MM'') || '' reportee a 13h (cotes NBA pas encore publiees la veille).'';\n'
               || E'      end if;\n';
begin
  select pg_get_functiondef(p.oid) into d
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'alert_check';
  if d is null then raise exception 'alert_check introuvable'; end if;
  if position('reporte13h' in d) > 0 then
    raise notice 'alert_check : correction deja en place, rien a faire';
    return;
  end if;
  if (length(d) - length(replace(d, ancre, ''))) / length(ancre) <> 1 then
    raise exception 'alert_check : ligne d''ancrage introuvable ou multiple';
  end if;
  execute replace(d, ancre, ancre || ajout);
end $$;
