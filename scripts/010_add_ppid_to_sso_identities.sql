-- 010: store each person's Emory PPID on their SSO identity.
-- Run once, by hand. NOT safe to re-run: a second run stops with "Duplicate column
-- name" and changes nothing. Existing rows are filled in at each person's next SSO
-- sign-in (app/api/auth/saml/callback/route.ts).

ALTER TABLE sso_identities ADD COLUMN ppid VARCHAR(64) NULL;
