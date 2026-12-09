SET search_path TO rag_line,pg_catalog;
ALTER TABLE chunks ADD COLUMN images jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK(jsonb_typeof(images)='array');
