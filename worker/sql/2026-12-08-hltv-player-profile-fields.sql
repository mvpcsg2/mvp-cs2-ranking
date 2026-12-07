-- Editable HLTV-style player profile fields.
ALTER TABLE public.cs2_players
  ADD COLUMN IF NOT EXISTS real_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS age SMALLINT,
  ADD COLUMN IF NOT EXISTS contract_status TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS top20_history TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS profile_prize_money NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS x_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS twitch_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS instagram_url TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hltv_url TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'cs2_players_age_range_check'
      AND conrelid = 'public.cs2_players'::regclass
  ) THEN
    ALTER TABLE public.cs2_players
      ADD CONSTRAINT cs2_players_age_range_check
      CHECK (age IS NULL OR age BETWEEN 13 AND 80);
  END IF;
END $$;
