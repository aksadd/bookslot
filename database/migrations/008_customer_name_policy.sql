-- The shared domain permits a nonblank single-character name (including CJK/emoji).
-- Keep the existing upper bound; align the persisted check with that rule.
ALTER TABLE appointments DROP CONSTRAINT appointments_customer_name_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_customer_name_check
 CHECK (length(customer_name) BETWEEN 1 AND 200);
