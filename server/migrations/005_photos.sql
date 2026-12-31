-- The pictures are files. A row without a post is a draft its owner hasn't posted yet.
CREATE TABLE photos (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  post_id    bigint UNIQUE REFERENCES posts (id),
  file       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  posted_at  timestamptz,
  CHECK ((post_id IS NULL) = (posted_at IS NULL))
);
CREATE INDEX photos_drafts ON photos (owner_id) WHERE post_id IS NULL;
