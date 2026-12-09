SET search_path TO rag_line,pg_catalog;
ALTER TABLE gate DROP CONSTRAINT gate_singleton_check;
ALTER TABLE gate ADD CONSTRAINT gate_singleton_check CHECK (singleton IN (1,2));
INSERT INTO gate(singleton) VALUES(2);
