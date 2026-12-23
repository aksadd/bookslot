-- Halt for explicit owner review on collisions; never merge account identities.
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM "user" GROUP BY lower(btrim(email)) HAVING count(*)>1) THEN
  RAISE EXCEPTION 'Account email normalization collisions require owner review before migration';
 END IF;
END
$$;
UPDATE "user" SET email=lower(btrim(email)) WHERE email<>lower(btrim(email));
CREATE UNIQUE INDEX user_email_canonical ON "user" (lower(btrim(email)));
