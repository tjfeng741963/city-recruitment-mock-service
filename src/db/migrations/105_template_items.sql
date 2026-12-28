-- Template versions are immutable. Keep the association when an imported item is renamed.
CREATE TABLE template_item_link (
  position_id INTEGER NOT NULL REFERENCES service_positions(id) ON DELETE CASCADE,
  template_id INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  faq_id INTEGER REFERENCES kb_faq(id) ON DELETE CASCADE,
  manual_id INTEGER REFERENCES recontact_templates(id) ON DELETE CASCADE,
  PRIMARY KEY (position_id, template_id, item_key),
  CHECK ((faq_id IS NULL) <> (manual_id IS NULL))
);
