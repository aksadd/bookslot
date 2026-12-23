CREATE UNIQUE INDEX waitlist_offer_operation_id
  ON waitlist_offers(organization_id,operation_id);
