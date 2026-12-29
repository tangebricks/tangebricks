-- multi-workspace 0003 (story 14.8): a workspace may require two-factor sign-in of its members. Only adds.
--
-- 'admins': owners and admins must have it on to use the workspace; 'everyone': every member; 'off' (the default): nobody.

ALTER TABLE mw_workspaces ADD COLUMN two_factor_rule TEXT NOT NULL DEFAULT 'off' CHECK (two_factor_rule IN ('off', 'admins', 'everyone'));
