-- "Tell me if anyone finds a blue backpack near me."
CREATE TABLE alerts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  item_type     text NOT NULL,
  colour        text,
  location      geography(Point, 4326),
  radius_metres int,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((location IS NULL) = (radius_metres IS NULL))
);
CREATE INDEX alerts_item_type ON alerts (item_type);
CREATE INDEX alerts_user ON alerts (user_id);

CREATE TABLE notifications (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  post_id      bigint NOT NULL REFERENCES posts (id) ON DELETE CASCADE,  -- the new found post
  lost_post_id bigint REFERENCES posts (id) ON DELETE CASCADE,           -- set when it matches their lost post
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, post_id) -- one per found item, even if it fits several alerts
);
CREATE INDEX posts_matching ON posts (item_type, kind) WHERE status = 'open' AND hidden_at IS NULL;
