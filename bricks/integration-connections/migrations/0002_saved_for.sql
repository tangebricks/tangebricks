-- integration-connections 0002: the address a workspace's saved credentials are used for.
--
-- A workflow step of an API writes it when it first uses the credentials after they were saved, or after this migration. NULL
-- until then, so every connection an app has goes on working. Connecting again clears it.
ALTER TABLE int_connections ADD COLUMN saved_for TEXT;
