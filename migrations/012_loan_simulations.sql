SET search_path TO rag_line,pg_catalog;
CREATE TABLE loan_simulation_consents (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version text NOT NULL,
  text_hash text NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version, text_hash)
);
CREATE TABLE loan_simulations (
  user_id uuid NOT NULL,
  id uuid NOT NULL,
  version text NOT NULL,
  text_hash text NOT NULL,
  property text NOT NULL CHECK (property IN ('takajo','kumagawa')),
  principal numeric NOT NULL CHECK (principal BETWEEN 0 AND 100000000),
  monthly numeric NOT NULL CHECK (monthly >= 0),
  annual numeric NOT NULL CHECK (annual = monthly * 12),
  ratio numeric NOT NULL CHECK (ratio >= 0),
  calculation_version integer NOT NULL DEFAULT 1,
  simulated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id,id),
  FOREIGN KEY (user_id,version,text_hash) REFERENCES loan_simulation_consents ON DELETE CASCADE
);
