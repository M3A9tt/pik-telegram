-- Роль «Мастер»: рабочие права администратора без управления доступом. Применяется при каждом migrate.
ALTER TABLE members DROP CONSTRAINT IF EXISTS members_role_check;
ALTER TABLE members ADD CONSTRAINT members_role_check CHECK (role IN ('admin', 'master', 'operator', 'viewer'));
DO $$
DECLARE name text;
BEGIN
  SELECT conname INTO name FROM pg_constraint WHERE conrelid = 'invites'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%viewer%';
  IF name IS NOT NULL THEN EXECUTE format('ALTER TABLE invites DROP CONSTRAINT %I', name); END IF;
  ALTER TABLE invites ADD CONSTRAINT invites_role_check CHECK (role IN ('admin', 'master', 'operator', 'viewer'));
  -- Наблюдатели с должностью «мастер» (колонка есть только в рабочей базе) становятся мастерами.
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_name = 'members' AND column_name = 'position') THEN
    EXECUTE $q$UPDATE members SET role = 'master' WHERE role = 'viewer' AND position = 'master'$q$;
  END IF;
END $$;
