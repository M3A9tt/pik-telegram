ALTER TABLE count_corrections DROP CONSTRAINT count_corrections_action_check;
ALTER TABLE count_corrections ADD CONSTRAINT count_corrections_action_check
  CHECK (action IN ('edit','mode','delete','add'));
