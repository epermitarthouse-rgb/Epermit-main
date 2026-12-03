-- A later incomplete refresh must not wipe a section that was already read in full,
-- must not replace that section's snapshot, and an Accela-only file list must not
-- soft-remove stored ePlan documents.
-- suspect_empty is unchanged: a complete empty read still refuses to clear live rows.

CREATE OR REPLACE FUNCTION public.apply_permit_sync_batch(p_batch JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := coalesce((p_batch ->> 'captured_at')::timestamptz, now());
  v_adapter TEXT := p_batch ->> 'adapter_key';
  v_credential UUID := nullif(p_batch ->> 'credential_id', '')::uuid;
  v_run UUID := nullif(p_batch ->> 'run_id', '')::uuid;
  v_permit JSONB := p_batch -> 'permit';
  v_permit_id UUID;
  v_created BOOLEAN;
  v_changed BOOLEAN;
  v_sections JSONB := coalesce(p_batch -> 'sections', '{}'::jsonb);
  v_section TEXT;
  v_sec JSONB;
  v_status TEXT;
  v_tables JSONB;
  v_tname TEXT;
  v_map RECORD;
  v_items JSONB;
  v_item JSONB;
  v_keys TEXT[];
  v_result TEXT;
  v_total_items INTEGER;
  v_active_rows INTEGER;
  v_count INTEGER;
  v_sec_summary JSONB;
  v_summary JSONB := '{}'::jsonb;
  v_changes_before BIGINT;
  v_changes_after BIGINT;
  v_snap JSONB;
  v_snap_inserted INTEGER := 0;
  v_removed_key TEXT;
  v_extra TEXT;
  v_kept_sections TEXT[] := ARRAY[]::text[];
BEGIN
  IF v_adapter IS NULL OR v_permit IS NULL THEN
    RAISE EXCEPTION 'batch requires adapter_key and permit' USING ERRCODE = '22023';
  END IF;

  FOR v_section IN SELECT jsonb_object_keys(v_sections) LOOP
    IF NOT (v_section = ANY (public._permit_known_sections())) THEN
      RAISE EXCEPTION 'unknown section "%"', v_section USING ERRCODE = '22023';
    END IF;
  END LOOP;

  SELECT u.permit_id, u.created, u.changed INTO v_permit_id, v_created, v_changed
  FROM public._permit_upsert_permit(v_adapter, v_permit ->> 'portal_record_id', v_permit -> 'fields', v_run, v_now) u;

  SELECT count(*) INTO v_changes_before FROM public.permit_changes WHERE permit_id = v_permit_id;

  PERFORM public._permit_link_source(v_permit_id, v_credential, v_run, v_now);

  FOR v_section IN SELECT jsonb_object_keys(v_sections) LOOP
    v_sec := v_sections -> v_section;
    v_status := coalesce(v_sec ->> 'status', 'failed');
    IF v_status NOT IN ('ok', 'partial', 'absent', 'failed') THEN
      RAISE EXCEPTION 'invalid status "%" for section %', v_status, v_section USING ERRCODE = '22023';
    END IF;
    v_tables := coalesce(v_sec -> 'tables', '{}'::jsonb);
    v_sec_summary := jsonb_build_object('inserted', 0, 'updated', 0, 'unchanged', 0, 'restored', 0, 'removed', 0);

    FOR v_tname IN SELECT jsonb_object_keys(v_tables) LOOP
      IF NOT EXISTS (SELECT 1 FROM public._permit_section_tables(v_section) m WHERE m.table_name = v_tname) THEN
        RAISE EXCEPTION 'table "%" is not part of section %', v_tname, v_section USING ERRCODE = '22023';
      END IF;
    END LOOP;

    IF v_status = 'ok' THEN
      SELECT coalesce(sum(jsonb_array_length(value)), 0) INTO v_total_items FROM jsonb_each(v_tables);
      IF v_total_items = 0 AND NOT coalesce((v_sec ->> 'confirmed_empty')::boolean, false) THEN
        v_active_rows := 0;
        FOR v_map IN SELECT * FROM public._permit_section_tables(v_section) LOOP
          EXECUTE format('SELECT count(*) FROM public.%I WHERE permit_id = $1 AND removed_at IS NULL', v_map.table_name)
            INTO v_count USING v_permit_id;
          v_active_rows := v_active_rows + v_count;
        END LOOP;
        IF v_active_rows > 0 THEN
          v_status := 'suspect_empty';
        END IF;
      END IF;
    END IF;

    IF v_status IN ('ok', 'partial') THEN
      FOR v_map IN SELECT * FROM public._permit_section_tables(v_section) LOOP
        v_items := coalesce(v_tables -> v_map.table_name, '[]'::jsonb);
        v_keys := ARRAY[]::text[];
        FOR v_item IN SELECT value FROM jsonb_array_elements(v_items) LOOP
          IF coalesce(v_item ->> 'key', '') = '' THEN
            RAISE EXCEPTION 'item without key in %', v_map.table_name USING ERRCODE = '22023';
          END IF;
          IF (v_item ->> 'key') = ANY (v_keys) THEN
            RAISE EXCEPTION 'duplicate key "%" in %', v_item ->> 'key', v_map.table_name USING ERRCODE = '22023';
          END IF;
          v_keys := v_keys || (v_item ->> 'key');
          v_result := public._permit_upsert_row(v_map.table_name, v_map.key_col, v_permit_id, v_item ->> 'key',
            coalesce(v_item -> 'fields', '{}'::jsonb), v_item ->> 'hash', v_section, v_run, v_now);
          v_sec_summary := jsonb_set(v_sec_summary, ARRAY[v_result], to_jsonb((v_sec_summary ->> v_result)::int + 1));
        END LOOP;

        IF v_status = 'ok' THEN
          -- An Accela-only "complete" file list must not soft-remove stored ePlan files.
          v_extra := '';
          IF v_map.table_name = 'permit_documents'
             AND NOT EXISTS (SELECT 1 FROM unnest(v_keys) k WHERE k LIKE 'eplan:%' OR k LIKE 'eplan-listed:%') THEN
            v_extra := format(' AND NOT (%I LIKE ''eplan:%%'' OR %I LIKE ''eplan-listed:%%'')', v_map.key_col, v_map.key_col);
          END IF;
          FOR v_removed_key IN EXECUTE format(
            'UPDATE public.%I SET removed_at = $3, updated_at = $3 WHERE permit_id = $1 AND removed_at IS NULL AND NOT (%I = ANY ($2))%s RETURNING %I',
            v_map.table_name, v_map.key_col, v_extra, v_map.key_col) USING v_permit_id, v_keys, v_now
          LOOP
            PERFORM public._permit_record_change(v_permit_id, v_section, v_map.table_name, v_removed_key, 'removed', NULL, v_run, v_now);
            v_sec_summary := jsonb_set(v_sec_summary, '{removed}', to_jsonb((v_sec_summary ->> 'removed')::int + 1));
          END LOOP;
        END IF;
      END LOOP;
    END IF;

    IF v_status IN ('partial', 'failed', 'absent') AND EXISTS (
      SELECT 1 FROM public.permit_section_state
      WHERE permit_id = v_permit_id AND section = v_section AND status = 'ok'
    ) THEN
      v_kept_sections := v_kept_sections || v_section;
    END IF;

    INSERT INTO public.permit_section_state AS s (
      permit_id, section, status, source_kind, content_hash, item_count, last_attempt_at, last_ok_at, last_error, consecutive_failures)
    VALUES (
      v_permit_id, v_section, v_status, v_sec ->> 'source_kind', v_sec ->> 'hash',
      nullif(v_sec ->> 'item_count', '')::int, v_now,
      CASE WHEN v_status IN ('ok', 'partial', 'absent') THEN v_now END,
      CASE WHEN v_status IN ('failed', 'suspect_empty') THEN coalesce(v_sec ->> 'error', v_status) END,
      CASE WHEN v_status IN ('failed', 'suspect_empty') THEN 1 ELSE 0 END)
    ON CONFLICT (permit_id, section) DO UPDATE SET
      status = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.status
        ELSE EXCLUDED.status
      END,
      source_kind = coalesce(EXCLUDED.source_kind, s.source_kind),
      content_hash = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.content_hash
        WHEN EXCLUDED.status IN ('ok', 'partial') THEN EXCLUDED.content_hash
        ELSE s.content_hash
      END,
      item_count = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.item_count
        WHEN EXCLUDED.status IN ('ok', 'partial') THEN EXCLUDED.item_count
        ELSE s.item_count
      END,
      last_attempt_at = EXCLUDED.last_attempt_at,
      last_ok_at = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.last_ok_at
        ELSE coalesce(EXCLUDED.last_ok_at, s.last_ok_at)
      END,
      last_error = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.last_error
        ELSE EXCLUDED.last_error
      END,
      consecutive_failures = CASE
        WHEN s.status = 'ok' AND EXCLUDED.status IN ('partial', 'failed', 'absent') THEN s.consecutive_failures
        WHEN EXCLUDED.status IN ('failed', 'suspect_empty') THEN s.consecutive_failures + 1
        ELSE 0
      END;

    v_summary := v_summary || jsonb_build_object(v_section, v_sec_summary || jsonb_build_object('status', v_status));
  END LOOP;

  -- Link responses to their comments by key.
  UPDATE public.permit_review_responses r
  SET comment_id = c.id
  FROM public.permit_review_comments c
  WHERE r.permit_id = v_permit_id AND c.permit_id = v_permit_id
    AND c.portal_comment_key = r.comment_key
    AND r.comment_id IS DISTINCT FROM c.id;

  -- Download lifecycle follows the portal permission; metadata is always kept.
  UPDATE public.permit_documents
  SET download_status = 'not_permitted'
  WHERE permit_id = v_permit_id AND download_permitted IS FALSE AND download_status IN ('not_requested', 'pending');
  UPDATE public.permit_documents
  SET download_status = 'not_requested'
  WHERE permit_id = v_permit_id AND download_permitted IS TRUE AND download_status = 'not_permitted';

  FOR v_snap IN SELECT value FROM jsonb_array_elements(coalesce(p_batch -> 'snapshots', '[]'::jsonb)) LOOP
    IF (v_snap ->> 'section') = ANY (v_kept_sections) THEN
      CONTINUE;
    END IF;
    IF NOT ((v_snap ->> 'section') = ANY (public._permit_known_sections())) THEN
      RAISE EXCEPTION 'unknown snapshot section "%"', v_snap ->> 'section' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.permit_snapshots (permit_id, section, source_kind, content_hash, payload, payload_bytes, run_id, captured_at)
    VALUES (v_permit_id, v_snap ->> 'section', v_snap ->> 'source_kind',
      coalesce(v_snap ->> 'hash', md5((v_snap -> 'payload')::text)),
      v_snap -> 'payload', octet_length((v_snap -> 'payload')::text), v_run, v_now)
    ON CONFLICT (permit_id, section, content_hash) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    v_snap_inserted := v_snap_inserted + v_count;
  END LOOP;

  SELECT count(*) INTO v_changes_after FROM public.permit_changes WHERE permit_id = v_permit_id;

  UPDATE public.permits
  SET last_synced_at = v_now,
      last_changed_at = CASE WHEN v_changes_after > v_changes_before THEN v_now ELSE last_changed_at END
  WHERE id = v_permit_id;

  RETURN jsonb_build_object(
    'permit_id', v_permit_id,
    'permit_created', v_created,
    'changes', (v_changes_after - v_changes_before) + CASE WHEN v_changed THEN 1 ELSE 0 END,
    'snapshots_inserted', v_snap_inserted,
    'sections', v_summary
  );
END;
$$;

