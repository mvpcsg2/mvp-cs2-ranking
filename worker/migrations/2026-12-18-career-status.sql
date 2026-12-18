ALTER TABLE public.cs2_players ADD COLUMN IF NOT EXISTS retired_at timestamptz;
CREATE OR REPLACE FUNCTION public.cstt_clear_retirement_on_team_assignment()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.team_id IS NOT NULL THEN NEW.retired_at := NULL; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER cstt_clear_retirement_on_team_assignment_trigger
BEFORE INSERT OR UPDATE OF team_id, retired_at ON public.cs2_players
FOR EACH ROW EXECUTE FUNCTION public.cstt_clear_retirement_on_team_assignment();
