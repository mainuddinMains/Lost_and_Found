-- Admins belong to a school or office. Communities have none.
ALTER TABLE users ADD COLUMN is_admin boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD CHECK (NOT is_admin OR group_id IS NOT NULL);

-- Set when an admin removes a post, or when enough people in a community report it.
ALTER TABLE posts ADD COLUMN hidden_at timestamptz;

CREATE TABLE reports (
  post_id     bigint NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
  reporter_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (post_id, reporter_id) -- one report per person per post
);
