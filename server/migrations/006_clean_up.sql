-- Archived: nobody claimed it in time. Its author can still see it.
ALTER TABLE posts DROP CONSTRAINT posts_status_check;
ALTER TABLE posts ADD CONSTRAINT posts_status_check CHECK (status IN ('open', 'claimed', 'returned', 'archived'));

-- Each school or office can choose its own limits. Communities use the defaults in src/clean-up.ts.
ALTER TABLE groups
  ADD COLUMN archive_after_days int NOT NULL DEFAULT 30 CHECK (archive_after_days > 0),
  ADD COLUMN keep_photos_days   int NOT NULL DEFAULT 30 CHECK (keep_photos_days > 0),
  ADD COLUMN keep_posts_days    int NOT NULL DEFAULT 365 CHECK (keep_posts_days > 0);

CREATE INDEX posts_created ON posts (created_at);
