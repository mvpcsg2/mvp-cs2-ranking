-- Preserve completed matches and player statistics when a team is deleted.
BEGIN;
ALTER TABLE public.team_matches ADD COLUMN IF NOT EXISTS team_name text NOT NULL DEFAULT '';
UPDATE public.team_matches m SET team_name=t.name FROM public.teams t WHERE m.team_id=t.id AND COALESCE(m.team_name,'')='';
CREATE OR REPLACE FUNCTION public.mvp_preserve_team_match_name()
RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $fn$
BEGIN
  IF NEW.team_id IS NOT NULL AND (TG_OP='INSERT' OR NEW.team_id IS DISTINCT FROM OLD.team_id OR COALESCE(NEW.team_name,'')='') THEN
    SELECT t.name INTO NEW.team_name FROM public.teams t WHERE t.id=NEW.team_id;
  END IF;
  RETURN NEW;
END;
$fn$;
DROP TRIGGER IF EXISTS trg_preserve_team_match_name ON public.team_matches;
CREATE TRIGGER trg_preserve_team_match_name BEFORE INSERT OR UPDATE OF team_id ON public.team_matches FOR EACH ROW EXECUTE FUNCTION public.mvp_preserve_team_match_name();
ALTER TABLE public.team_matches ALTER COLUMN team_id DROP NOT NULL;
ALTER TABLE public.team_matches DROP CONSTRAINT IF EXISTS team_matches_team_id_fkey;
ALTER TABLE public.team_matches ADD CONSTRAINT team_matches_team_id_fkey FOREIGN KEY (team_id) REFERENCES public.teams(id) ON DELETE SET NULL;
COMMIT;
