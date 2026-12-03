# Community teams rollout

This feature is intentionally isolated on `feature/community-team-applications`. It is not deployed to the production Worker or Pages site.

## Apply the Neon migration

Open the same Neon branch used by the Worker and run:

`worker/sql/2026-12-03-community-teams.sql`

If you already applied an earlier version of this feature migration before the RLS correction, also run `worker/sql/2026-12-03-community-teams-corrective.sql`. It disables the accidental row-level-security setting on `mvp_auth_users`; the existing Worker uses the database role directly and the auth schema does not define RLS policies.

The migration adds:
- verified Steam ID storage and one-time OpenID state/nonce tables;
- team creation requests and moderator review metadata;
- team memberships, captain roles, and join applications;
- FACEIT profile fields on authenticated accounts.

Do not run the migration against a different Neon branch than the Worker uses.

## Worker configuration

The existing `DATABASE_URL` (or Hyperdrive binding) is required. FACEIT linking also requires the existing Cloudflare secret `FACEIT_API_KEY`; the feature does not put this key in browser code.

Optional Worker variable:
- `SITE_URL`: canonical HTTPS Pages origin used after the Steam OpenID callback. Defaults to `https://mvp-cs2-ranking.pages.dev`.

Steam linking uses Steam OpenID 2.0 and requires no Steam API key and never asks a player for their Steam password. The Worker verifies the signed OpenID response server-side, validates the return URL and nonce freshness, and enforces a unique SteamID64 per CSTT account.

## Deployment order

1. Review and apply the Neon migration (and the corrective migration if the earlier version was already applied).
2. Deploy the updated Worker to a non-production preview first. The preview Hyperdrive binding is configured in `worker/wrangler.toml`.
3. Point a Pages preview deployment at that Worker and test Steam linking, team creation review, join requests, captain actions, and public team profiles.
4. Only after explicit approval, deploy the Worker and Pages changes to production.

The R2 bucket used for images is the existing `mvp-cs2-assets` storage integration. Team logos and member avatars are uploaded there; only their public HTTPS URLs are stored in the database.

## Privacy and authorization

- Telegram contacts and application messages are returned only to the assigned team captain.
- Team creation requests are visible only to admins and moderators with `manage_teams`.
- Public team profiles expose accepted member usernames, Steam IDs, FACEIT names/Elo, roles, and member avatars, but never Telegram contacts or join-request messages.
- Steam IDs are verified by Steam OpenID; a typed Steam URL is not accepted as proof.
