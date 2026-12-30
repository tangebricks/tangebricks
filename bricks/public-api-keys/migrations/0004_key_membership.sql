-- public-api-keys 0004 (story 14.32): a key ends with its creator's membership. Only adds.
-- member_since: the creator's mw_members.joined_at when the key was made (the way rbac-policy ties a role to a membership).
-- The key works only while the creator still has that same membership, so it stays ended if they join again later. Keys
-- made before this migration have none: they work when they were made during the creator's current membership.
ALTER TABLE key_api_keys ADD COLUMN member_since TEXT;
