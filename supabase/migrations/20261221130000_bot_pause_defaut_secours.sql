-- 21/12 (James) : « Publication automatique » à 3 choix + secours de 21:00.
-- 1) Réglage permanent « Éteint tous les jours » (une ligne = ce type de fiche du bot est créé caché chaque jour,
--    jusqu'à remise sur Auto). Le réglage « Éteint ce jour » reste dans bot_pause_publication.
create table if not exists public.bot_pause_defaut (
  type       text primary key check (type in ('foot_p1','foot_p2','foot_p3','foot_exact','basket')),
  created_at timestamptz not null default now(),
  created_by uuid default auth.uid()
);
alter table public.bot_pause_defaut enable row level security;
drop policy if exists "admin lit" on public.bot_pause_defaut;
create policy "admin lit" on public.bot_pause_defaut for select using (public.is_admin());
drop policy if exists "admin ajoute" on public.bot_pause_defaut;
create policy "admin ajoute" on public.bot_pause_defaut for insert with check (public.is_admin());
drop policy if exists "admin retire" on public.bot_pause_defaut;
create policy "admin retire" on public.bot_pause_defaut for delete using (public.is_admin());

-- 2) Deux colonnes sur les fiches (NULL pour toutes les fiches existantes : rien ne change pour elles) :
--    bot_type   = palier de la fiche, écrit par le bot (jamais deviné d'après le code) ;
--    secours_at = heure à laquelle une fiche cachée du bot se publie seule si aucune autre fiche du même palier
--                 n'est publiée ce jour-là (NULL = pas de secours, ex. « Garder cachée »).
alter table public.tickets add column if not exists bot_type text;
alter table public.tickets add column if not exists secours_at timestamptz;
do $$ begin
  alter table public.tickets add constraint tickets_bot_type_valide
    check (bot_type is null or bot_type in ('foot_p1','foot_p2','foot_p3','foot_exact','basket'));
exception when duplicate_object then null; end $$;
create index if not exists tickets_secours_idx on public.tickets (secours_at) where published = false and secours_at is not null;

-- 3) 22/12 (James) : « Secours : Oui / Non » sous un palier éteint (pour un jour ou pour tous les jours).
--    sans_secours = true -> la fiche cachée du bot n'a AUCUN secours (secours_at NULL) : elle ne part jamais seule.
--    false (par défaut, valeur de toutes les lignes existantes) = comportement actuel, secours gardé.
alter table public.bot_pause_publication add column if not exists sans_secours boolean not null default false;
alter table public.bot_pause_defaut      add column if not exists sans_secours boolean not null default false;
--    L'admin change seulement ce réglage sur une ligne existante (les autres colonnes ne bougent pas).
drop policy if exists "admin modifie" on public.bot_pause_publication;
create policy "admin modifie" on public.bot_pause_publication for update using (public.is_admin()) with check (public.is_admin());
drop policy if exists "admin modifie" on public.bot_pause_defaut;
create policy "admin modifie" on public.bot_pause_defaut for update using (public.is_admin()) with check (public.is_admin());
