-- Рассылка цеха. В рабочей базе номер 28 был занят другой миграцией, и эти таблицы не создались.
-- Поэтому применяется при каждом migrate (IF NOT EXISTS), без номера.
CREATE TABLE IF NOT EXISTS workshop_subscribers (
  member_id text PRIMARY KEY REFERENCES members(id),
  subscribed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workshop_deliveries (
  day date NOT NULL,
  hour integer NOT NULL CHECK (hour IN (11,13,16,18)),
  member_id text NOT NULL REFERENCES members(id),
  state text NOT NULL CHECK (state IN ('sending','sent','retry','uncertain','blocked')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day,hour,member_id)
);

-- Мастерам рассылка включена по умолчанию: получают, пока сами не отключат. Отключение помним здесь,
-- чтобы ни migrate, ни смена роли не подписали человека снова.
CREATE TABLE IF NOT EXISTS workshop_optouts (
  member_id text PRIMARY KEY REFERENCES members(id),
  opted_out_at timestamptz NOT NULL DEFAULT now()
);
