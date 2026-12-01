CREATE TABLE attachments_new (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL
    REFERENCES messages(id) ON DELETE CASCADE,
  image_data BLOB NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL
    CHECK(size_bytes <= 1500000),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

DROP TABLE attachments;

ALTER TABLE attachments_new RENAME TO attachments;

CREATE INDEX idx_attachments_message
ON attachments(message_id);