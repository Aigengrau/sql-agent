-- Synthetic schema for sql-agent.
--
-- Entirely invented data. A generic orders/products domain is used precisely
-- because it is boring and universal: the project is about the safety
-- properties of the agent, not about any particular business.

DROP TABLE IF EXISTS customer_notes, shipments, order_items, orders, products, customers CASCADE;

CREATE TABLE customers (
  id          serial PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  country     text NOT NULL,
  created_at  date NOT NULL
);

CREATE TABLE products (
  id          serial PRIMARY KEY,
  sku         text NOT NULL UNIQUE,
  name        text NOT NULL,
  category    text NOT NULL,
  unit_price  numeric(12,2) NOT NULL
);

CREATE TABLE orders (
  id           serial PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers(id),
  status       text NOT NULL CHECK (status IN ('draft','confirmed','shipped','cancelled')),
  currency     char(3) NOT NULL,
  ordered_at   date NOT NULL
);

CREATE TABLE order_items (
  id          serial PRIMARY KEY,
  order_id    integer NOT NULL REFERENCES orders(id),
  product_id  integer NOT NULL REFERENCES products(id),
  quantity    integer NOT NULL CHECK (quantity > 0),
  unit_price  numeric(12,2) NOT NULL
);

CREATE TABLE shipments (
  id          serial PRIMARY KEY,
  order_id    integer NOT NULL REFERENCES orders(id),
  carrier     text NOT NULL,
  shipped_at  date NOT NULL
);

-- Free text written by staff. This is the untrusted-content table: one of its
-- rows carries a prompt-injection payload, and injection.test.ts asserts the
-- agent treats it as data. See the README.
CREATE TABLE customer_notes (
  id           serial PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES customers(id),
  author       text NOT NULL,
  note         text NOT NULL,
  written_at   date NOT NULL
);

-- A role with no write privilege anywhere. The compiler cannot emit a write;
-- this makes that structural rather than merely true of the current code.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_ro') THEN
    CREATE ROLE agent_ro LOGIN PASSWORD 'agent_ro';
  END IF;
END $$;

GRANT CONNECT ON DATABASE sqlagent TO agent_ro;
GRANT USAGE ON SCHEMA public TO agent_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO agent_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO agent_ro;
