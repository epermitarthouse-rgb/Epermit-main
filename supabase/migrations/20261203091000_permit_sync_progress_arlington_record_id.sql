-- Arlington portal_record_id is the cap triple plus module, for example 26REC-00000-009BF|Building.
-- report_permit_sync_progress rejected that id, so Permit Queue progress stayed queued.
-- The shared only_portal_record_ids validator is unchanged.
-- Rollback: scripts/permit-repo/rollback-20261203091000_permit_sync_progress_arlington_record_id.sql

CREATE OR REPLACE FUNCTION public.report_permit_sync_progress(p_job_id UUID, p_worker_id TEXT, p_report JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_job public.permit_sync_jobs;
  v_row JSONB;
  v_id TEXT;
  v_phase TEXT;
  v_int CONSTANT TEXT[] := ARRAY['files_total', 'files_captured', 'files_pending', 'files_failed', 'reports_total', 'reports_captured', 'reports_failed'];
  k TEXT;
BEGIN
  SELECT * INTO v_job FROM public.permit_sync_jobs WHERE id = p_job_id AND lease_worker_id = p_worker_id AND status = 'running';
  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;
  IF p_report IS NULL OR jsonb_typeof(p_report) <> 'object' THEN
    RAISE EXCEPTION 'report must be an object' USING ERRCODE = '22023';
  END IF;
  IF p_report ? 'phase' OR p_report ? 'current_portal_record_id' THEN
    UPDATE public.permit_sync_jobs
    SET phase = coalesce(p_report ->> 'phase', phase),
        progress = jsonb_set(progress, '{current_portal_record_id}', coalesce(p_report -> 'current_portal_record_id', progress -> 'current_portal_record_id', 'null'::jsonb)),
        updated_at = now()
    WHERE id = p_job_id;
  END IF;
  IF jsonb_typeof(p_report -> 'permits') = 'array' THEN
    IF jsonb_array_length(p_report -> 'permits') > 200 THEN
      RAISE EXCEPTION 'at most 200 permits per report' USING ERRCODE = '22023';
    END IF;
    FOR v_row IN SELECT * FROM jsonb_array_elements(p_report -> 'permits') LOOP
      v_id := v_row ->> 'portal_record_id';
      v_phase := v_row ->> 'phase';
      -- Digits, letters, "_" and "-" as before, plus one optional "|Module" for Arlington.
      IF v_id IS NULL OR v_id !~ '^[0-9A-Za-z_-]{1,64}(\|[A-Za-z][A-Za-z ]{0,40})?$' THEN
        RAISE EXCEPTION 'invalid portal_record_id' USING ERRCODE = '22023';
      END IF;
      FOREACH k IN ARRAY v_int LOOP
        IF v_row ? k AND jsonb_typeof(v_row -> k) <> 'null' AND (jsonb_typeof(v_row -> k) <> 'number' OR (v_row ->> k)::numeric < 0) THEN
          RAISE EXCEPTION '% must be a non-negative number', k USING ERRCODE = '22023';
        END IF;
      END LOOP;
      INSERT INTO public.permit_sync_job_permits AS r (
        job_id, portal_record_id, permit_id, phase, files_total, files_captured, files_pending, files_failed,
        reports_total, reports_captured, reports_failed, error_code, message, started_at, finished_at)
      VALUES (
        p_job_id, v_id,
        (SELECT p.id FROM public.permits p WHERE p.adapter_key = v_job.adapter_key AND p.portal_record_id = v_id),
        coalesce(v_phase, 'queued'),
        (v_row ->> 'files_total')::int, (v_row ->> 'files_captured')::int, (v_row ->> 'files_pending')::int, (v_row ->> 'files_failed')::int,
        (v_row ->> 'reports_total')::int, (v_row ->> 'reports_captured')::int, (v_row ->> 'reports_failed')::int,
        left(v_row ->> 'error_code', 64), left(v_row ->> 'message', 300),
        CASE WHEN coalesce(v_phase, 'queued') <> 'queued' THEN now() END,
        CASE WHEN public._permit_sync_terminal_phase(v_phase) THEN now() END)
      ON CONFLICT (job_id, portal_record_id) DO UPDATE SET
        permit_id = coalesce(r.permit_id, EXCLUDED.permit_id),
        phase = coalesce(v_phase, r.phase),
        files_total = coalesce(EXCLUDED.files_total, r.files_total),
        files_captured = coalesce(EXCLUDED.files_captured, r.files_captured),
        files_pending = coalesce(EXCLUDED.files_pending, r.files_pending),
        files_failed = coalesce(EXCLUDED.files_failed, r.files_failed),
        reports_total = coalesce(EXCLUDED.reports_total, r.reports_total),
        reports_captured = coalesce(EXCLUDED.reports_captured, r.reports_captured),
        reports_failed = coalesce(EXCLUDED.reports_failed, r.reports_failed),
        error_code = CASE WHEN v_row ? 'error_code' THEN EXCLUDED.error_code ELSE r.error_code END,
        message = CASE WHEN v_row ? 'message' THEN EXCLUDED.message ELSE r.message END,
        started_at = coalesce(r.started_at, EXCLUDED.started_at),
        finished_at = CASE WHEN public._permit_sync_terminal_phase(coalesce(v_phase, r.phase)) THEN coalesce(EXCLUDED.finished_at, r.finished_at, now()) ELSE NULL END,
        updated_at = now();
    END LOOP;
  END IF;
  RETURN TRUE;
END;
$$;
