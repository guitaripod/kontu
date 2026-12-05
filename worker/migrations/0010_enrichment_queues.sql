CREATE INDEX idx_listings_country_shore_seen ON listings(country, shore, first_seen);
CREATE INDEX idx_listings_country_year_seen ON listings(country, year_built, first_seen);
