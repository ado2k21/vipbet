-- 22/12 (James) : « Coller une fiche » et « + Nouvelle fiche » échouaient avec « DELETE requires a WHERE clause » :
-- la protection safeupdate de Supabase (connexions du site) refuse un DELETE sans condition.
-- Seul changement : « delete from _legs_regles; » -> « delete from _legs_regles where true; » (même effet : vider la table temporaire).
CREATE OR REPLACE FUNCTION public.admin_save_ticket(p_id uuid, p_ticket jsonb, p_legs jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_id   uuid;
  v_code text;
  v_rank int;
  v_date date;
  v_n    int;
begin
  if not is_admin() then
    raise exception 'non_autorise';
  end if;

  if p_legs is null or jsonb_typeof(p_legs) <> 'array' or jsonb_array_length(p_legs) = 0 then
    raise exception 'aucune_selection';
  end if;

  v_rank := (p_ticket->>'min_plan_rank')::int;
  v_date := (p_ticket->>'play_date')::date;
  if v_rank is null or v_date is null then
    raise exception 'champs_manquants';
  end if;

  select count(*) into v_n
  from jsonb_array_elements(p_legs) e
  where coalesce((e->>'odd')::numeric, 0) <= 0
     or coalesce(btrim(e->>'match_label'), '') = ''
     or coalesce(btrim(e->>'pick'), '') = '';
  if v_n > 0 then
    raise exception 'selection_invalide';
  end if;

  -- Toujours creee, meme a la creation d'une fiche : l'insert final la
  -- reference dans tous les cas (elle reste simplement vide si p_id is null).
  create temp table if not exists _legs_regles (
    fixture_id bigint, pick text, result text, settled_at timestamptz
  ) on commit drop;
  delete from _legs_regles where true;   -- 22/12 : « where true » exigé par safeupdate

  v_code := nullif(btrim(coalesce(p_ticket->>'code', '')), '');
  if v_code is null then
    v_code := 'F-' || to_char(v_date, 'DDMMYY') || '-P' || v_rank;
    if exists (select 1 from tickets where code = v_code and (p_id is null or id <> p_id)) then
      v_code := v_code || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 4);
    end if;
  end if;

  if p_id is null then
    insert into tickets (code, sport, min_plan_rank, status, confidence, play_date, published, source)
    values (v_code,
            coalesce(p_ticket->>'sport', 'foot'),
            v_rank,
            coalesce(p_ticket->>'status', 'pending'),
            nullif(p_ticket->>'confidence', '')::int,
            v_date,
            coalesce((p_ticket->>'published')::boolean, false),
            'admin')
    returning id into v_id;
  else
    -- source volontairement absente du SET : une fiche generee par le bot
    -- reste marquee 'bot' meme apres une correction manuelle de l'admin.
    update tickets
    set code = v_code,
        sport = coalesce(p_ticket->>'sport', sport),
        min_plan_rank = v_rank,
        status = coalesce(p_ticket->>'status', status),
        confidence = nullif(p_ticket->>'confidence', '')::int,
        play_date = v_date,
        published = coalesce((p_ticket->>'published')::boolean, false)
    where id = p_id
    returning id into v_id;
    if v_id is null then
      raise exception 'fiche_introuvable';
    end if;

    insert into _legs_regles (fixture_id, pick, result, settled_at)
    select fixture_id, pick, result, settled_at
    from ticket_legs
    where ticket_id = v_id and result is not null;

    delete from ticket_legs where ticket_id = v_id;
  end if;

  insert into ticket_legs (ticket_id, match_label, match_time, league, market, pick, odd, position, fixture_id, result, kickoff_at, settled_at)
  select v_id,
         btrim(e->>'match_label'),
         nullif(btrim(coalesce(e->>'match_time', '')), ''),
         nullif(btrim(coalesce(e->>'league', '')), ''),
         nullif(btrim(coalesce(e->>'market', '')), ''),
         btrim(e->>'pick'),
         (e->>'odd')::numeric,
         (ord - 1)::int,
         nullif(e->>'fixture_id', '')::bigint,
         coalesce(
           (select r.result from _legs_regles r
             where r.fixture_id is not distinct from nullif(e->>'fixture_id', '')::bigint
               and r.pick = btrim(e->>'pick')
             limit 1),
           nullif(e->>'result', '')
         ),
         nullif(e->>'kickoff_at', '')::timestamptz,
         (select r.settled_at from _legs_regles r
           where r.fixture_id is not distinct from nullif(e->>'fixture_id', '')::bigint
             and r.pick = btrim(e->>'pick')
           limit 1)
  from jsonb_array_elements(p_legs) with ordinality as t(e, ord);

  return v_id;
end;
$function$;
