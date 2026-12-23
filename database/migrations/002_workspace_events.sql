CREATE TABLE workspace_events (
 id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id),
 actor_user_id text NOT NULL REFERENCES "user"(id), action text NOT NULL,
 occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspace_events_timeline ON workspace_events(organization_id,occurred_at,id);
