-- subscription-plans 0006 (story 14.12): canceling and resuming a recurring subscription at the provider. Adds only.
-- ends_at: when the provider said, the last time it was asked, that it will end the subscription; NULL: it goes on. It is not
-- canceled_at, which is an end that has come. A resume clears it, and so does a payment for a period that starts after it.
ALTER TABLE sub_provider_links ADD COLUMN ends_at TEXT;
