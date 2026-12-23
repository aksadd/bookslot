-- Per-workspace ordering and opaque refresh markers. No cross-tenant global counter.
ALTER TABLE organizations ADD COLUMN event_revision bigint NOT NULL DEFAULT 0,
 ADD COLUMN event_token uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE workspace_events ADD COLUMN revision bigint;
WITH ordered AS (
 SELECT id,row_number() OVER(PARTITION BY organization_id ORDER BY occurred_at,id) AS revision
 FROM workspace_events
) UPDATE workspace_events e SET revision=o.revision FROM ordered o WHERE e.id=o.id;
UPDATE organizations o SET event_revision=coalesce((SELECT max(e.revision) FROM workspace_events e WHERE e.organization_id=o.id),0);
ALTER TABLE workspace_events ALTER COLUMN revision SET NOT NULL;
CREATE UNIQUE INDEX workspace_event_revision ON workspace_events(organization_id,revision);
ALTER TABLE workspace_events ALTER COLUMN actor_user_id DROP NOT NULL;

CREATE FUNCTION bookslot_assign_event_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE organizations SET event_revision=event_revision+1,event_token=gen_random_uuid()
 WHERE id=NEW.organization_id RETURNING event_revision INTO NEW.revision;
 IF NOT FOUND THEN RAISE EXCEPTION 'Workspace event requires tenant context' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END
$$;
CREATE TRIGGER workspace_event_revision_before_insert BEFORE INSERT ON workspace_events
 FOR EACH ROW EXECUTE FUNCTION bookslot_assign_event_revision();
