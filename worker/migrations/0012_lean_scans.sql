CREATE INDEX idx_listings_shore_pending ON listings(first_seen)
  WHERE shore IS NULL AND lat IS NOT NULL AND lon IS NOT NULL AND status = 'active';
CREATE INDEX idx_properties_finnish ON properties(id) WHERE country = 'FI';

CREATE TABLE scan_stats (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  scanned INTEGER NOT NULL,
  municipalities INTEGER NOT NULL,
  unread INTEGER NOT NULL,
  updated INTEGER
);
