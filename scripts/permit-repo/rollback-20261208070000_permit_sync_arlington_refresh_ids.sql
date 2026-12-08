-- Rollback for supabase/migrations/20261208070000_permit_sync_arlington_refresh_ids.sql.
-- Restores _permit_sync_request as defined in 20261113100000 and drops the adapter-aware validator overload.
-- Run in one transaction:
--   supabase db query --linked -f scripts/permit-repo/rollback-20261208070000_permit_sync_arlington_refresh_ids.sql
--   supabase migration repair --status reverted 20261208070000

BEGIN;

CREATE OR REPLACE FUNCTION public._permit_sync_request(p_credential_id UUID, p_ids TEXT[], p_trigger TEXT, p_requested_by UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_source public.permit_sync_sources%ROWTYPE;
  v_job public.permit_sync_jobs%ROWTYPE;
  v_mode TEXT;
  v_defaults JSONB;
  v_max INTEGER;
  v_ids TEXT[];
  v_scope TEXT[];
  v_done JSONB;
  v_pending BOOLEAN;
  v_result TEXT := 'created';
  v_id UUID;
BEGIN
  IF p_trigger NOT IN ('manual', 'scheduled') THEN
    RAISE EXCEPTION 'unknown trigger %', p_trigger USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_source FROM public.permit_sync_sources WHERE credential_id = p_credential_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no permit sync source for credential' USING ERRCODE = 'P0002';
  END IF;
  IF v_source.status IN ('needs_encryption', 'auth_failed', 'paused', 'waiting_user') THEN
    RAISE EXCEPTION 'source status % does not allow runs', v_source.status USING ERRCODE = '22023';
  END IF;
  IF p_trigger = 'scheduled' AND NOT v_source.automation_enabled THEN
    RAISE EXCEPTION 'automation is disabled for this source' USING ERRCODE = '22023';
  END IF;
  IF p_ids IS NOT NULL AND cardinality(p_ids) = 0 THEN
    RAISE EXCEPTION 'no permits requested' USING ERRCODE = '22023';
  END IF;

  v_mode := coalesce(v_source.settings ->> 'worker_mode', 'deep');
  v_defaults := coalesce(v_source.settings -> 'deep_defaults', '{}'::jsonb) - 'only_portal_record_ids';
  v_max := coalesce((v_source.settings ->> 'max_attempts')::int, CASE WHEN v_mode = 'deep' THEN 5 ELSE 3 END);
  v_ids := (SELECT array_agg(DISTINCT x ORDER BY x) FROM unnest(p_ids) x);
  IF v_ids IS NOT NULL THEN
    PERFORM public._permit_sync_validate_options(jsonb_build_object('only_portal_record_ids', to_jsonb(v_ids)));
  END IF;

  -- 1. A queued job has not been claimed: widen it.
  SELECT * INTO v_job FROM public.permit_sync_jobs WHERE credential_id = p_credential_id AND status = 'queued' FOR UPDATE;
  IF FOUND AND NOT v_job.coalescible THEN
    IF p_trigger = 'scheduled' THEN
      RETURN jsonb_build_object('job_id', v_job.id, 'result', 'skipped_busy', 'status', 'queued');
    END IF;
    RAISE EXCEPTION 'a controlled job with exact options is queued for this source; let it run or cancel it first' USING ERRCODE = '55000';
  END IF;
  IF FOUND THEN
    v_scope := public._permit_sync_merge_scope(public._permit_sync_job_scope(v_job.options), v_ids);
    UPDATE public.permit_sync_jobs
    SET options = public._permit_sync_with_scope(options, v_scope),
        worker_mode = v_mode,
        trigger = CASE WHEN p_trigger = 'manual' THEN 'manual' ELSE trigger END,
        requested_by = coalesce(requested_by, p_requested_by),
        max_attempts = GREATEST(max_attempts, v_max),
        next_attempt_at = LEAST(next_attempt_at, now()),
        updated_at = now()
    WHERE id = v_job.id;
    INSERT INTO public.permit_sync_events (job_id, level, code, message, data)
    VALUES (v_job.id, 'info', 'coalesced', p_trigger, jsonb_build_object('into', 'queued', 'requested', to_jsonb(v_ids), 'scope', to_jsonb(v_scope)));
    PERFORM public._permit_sync_seed_progress(v_job.id, p_credential_id, v_source.adapter_key, v_ids);
    RETURN jsonb_build_object('job_id', v_job.id, 'result', 'merged', 'status', 'queued');
  END IF;

  SELECT * INTO v_job FROM public.permit_sync_jobs
  WHERE credential_id = p_credential_id AND status IN ('running', 'retry_wait', 'waiting_user') FOR UPDATE;
  IF FOUND THEN
    IF p_trigger = 'scheduled' THEN
      RETURN jsonb_build_object('job_id', v_job.id, 'result', 'skipped_busy', 'status', v_job.status);
    END IF;
    IF v_job.status = 'waiting_user' THEN
      RAISE EXCEPTION 'the source is waiting for the user (MFA or CAPTCHA); resume it first' USING ERRCODE = '55000';
    END IF;

    -- 2. A job in back-off is not running: widen it, reprocess what was asked for, and pull it forward.
    IF v_job.status = 'retry_wait' AND v_job.worker_mode = v_mode AND v_job.coalescible THEN
      v_scope := public._permit_sync_merge_scope(public._permit_sync_job_scope(v_job.options), v_ids);
      v_done := CASE WHEN v_ids IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(d) FROM jsonb_array_elements(coalesce(v_job.checkpoint -> 'done', '[]'::jsonb)) d
        WHERE NOT ((d #>> '{}') = ANY (v_ids))), '[]'::jsonb) END;
      UPDATE public.permit_sync_jobs
      SET options = public._permit_sync_with_scope(options, v_scope),
          checkpoint = jsonb_set(checkpoint, '{done}', v_done),
          trigger = 'manual',
          max_attempts = GREATEST(max_attempts, v_max),
          next_attempt_at = CASE WHEN error_code = 'rate_limited' THEN next_attempt_at ELSE LEAST(next_attempt_at, now()) END,
          updated_at = now()
      WHERE id = v_job.id;
      INSERT INTO public.permit_sync_events (job_id, level, code, message, data)
      VALUES (v_job.id, 'info', 'coalesced', p_trigger, jsonb_build_object('into', 'retry_wait', 'requested', to_jsonb(v_ids), 'scope', to_jsonb(v_scope)));
      PERFORM public._permit_sync_seed_progress(v_job.id, p_credential_id, v_source.adapter_key, v_ids);
      RETURN jsonb_build_object('job_id', v_job.id, 'result', 'merged', 'status', 'retry_wait');
    END IF;

    -- 3. The running job will still reach every requested permit: nothing to add.
    v_pending := CASE WHEN v_ids IS NULL
      THEN jsonb_array_length(coalesce(v_job.checkpoint -> 'done', '[]'::jsonb)) = 0
      ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(coalesce(v_job.checkpoint -> 'done', '[]'::jsonb)) d WHERE d = ANY (v_ids))
    END;
    IF v_job.status = 'running' AND v_job.worker_mode = v_mode AND v_job.coalescible AND v_pending
       AND (public._permit_sync_job_scope(v_job.options) IS NULL OR (v_ids IS NOT NULL AND v_ids <@ public._permit_sync_job_scope(v_job.options))) THEN
      RETURN jsonb_build_object('job_id', v_job.id, 'result', 'already_covered', 'status', 'running');
    END IF;
    v_result := 'queued_follow_up';
  END IF;

  -- 4. New job (alone, or the single follow-up behind the job in flight).
  INSERT INTO public.permit_sync_jobs (credential_id, adapter_key, trigger, requested_by, worker_mode, options, max_attempts, phase, coalescible)
  VALUES (p_credential_id, v_source.adapter_key, p_trigger, p_requested_by, v_mode,
          public._permit_sync_validate_options(public._permit_sync_with_scope(v_defaults, v_ids)), v_max, 'queued', true)
  RETURNING id INTO v_id;
  INSERT INTO public.permit_sync_events (job_id, level, code, message, data)
  VALUES (v_id, 'info', 'enqueued', p_trigger, jsonb_build_object('worker_mode', v_mode, 'requested', to_jsonb(v_ids), 'behind', CASE WHEN v_result = 'queued_follow_up' THEN v_job.id END));
  PERFORM public._permit_sync_seed_progress(v_id, p_credential_id, v_source.adapter_key, v_ids);
  RETURN jsonb_build_object('job_id', v_id, 'result', v_result, 'status', 'queued');
END;
$$;

DROP FUNCTION IF EXISTS public._permit_sync_validate_options(jsonb, text);

COMMIT;
