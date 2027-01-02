-- 091: a card's move keeps who made it (card b3488286).
--
-- WHY
-- Owner, 2027-01-02, asked for a Now view that shows cards moving and said yes to "build it like that page, with who
-- moved it". The database already writes one row per move (execution_history, event status_changed), but that row
-- names nobody.
--
-- WHAT THIS DOES (one function replaced; no table, column or trigger changed, no row written; safe to run twice)
--   log_step_status_change  as before, and the status_changed row's metadata is {"by": <name>} when the statement that
--                           moved the card said who it was. The app says so with set_config('app.mover', name, true)
--                           inside the same UPDATE (lib/work/mover.ts), so it lasts for that statement only and can
--                           never be left over for the next one. Nothing said: metadata stays NULL, as it is today.
-- Moves from before this stay without a name.
--
-- Rollback: run the CREATE OR REPLACE FUNCTION log_step_status_change in 051_fix_execution_history_user_id.sql.

CREATE OR REPLACE FUNCTION public.log_step_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_user_id UUID;
  v_mover TEXT := NULLIF(btrim(current_setting('app.mover', true)), '');
BEGIN
  -- Derive the owning user from the parent project (project_steps has no user_id)
  SELECT user_id INTO v_user_id FROM projects WHERE id = NEW.project_id;
  v_user_id := COALESCE(v_user_id, '00000000-0000-0000-0000-000000000001');

  IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO execution_history (
      project_id, step_id, event_type, description, old_value, new_value, metadata, user_id
    ) VALUES (
      NEW.project_id,
      NEW.id,
      'status_changed',
      'Step status changed from ' || OLD.status || ' to ' || NEW.status,
      jsonb_build_object('status', OLD.status, 'progress', OLD.progress),
      jsonb_build_object('status', NEW.status, 'progress', NEW.progress),
      CASE WHEN v_mover IS NOT NULL THEN jsonb_build_object('by', v_mover) END,
      v_user_id
    );
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status != 'completed' AND NEW.status = 'completed' THEN
    INSERT INTO execution_history (
      project_id, step_id, event_type, description, new_value, user_id
    ) VALUES (
      NEW.project_id,
      NEW.id,
      'step_completed',
      'Step "' || NEW.title || '" completed',
      jsonb_build_object(
        'estimated_hours', NEW.estimated_hours,
        'actual_hours', NEW.actual_hours,
        'variance', NEW.actual_hours - NEW.estimated_hours
      ),
      v_user_id
    );
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.status != 'in-progress' AND NEW.status = 'in-progress' THEN
    INSERT INTO execution_history (
      project_id, step_id, event_type, description, user_id
    ) VALUES (
      NEW.project_id,
      NEW.id,
      'step_started',
      'Step "' || NEW.title || '" started',
      v_user_id
    );
  END IF;

  RETURN NEW;
END;
$function$;
