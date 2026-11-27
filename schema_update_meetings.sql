-- 회의 기록(STT) 전용 테이블 및 원자적 세그먼트 누적 RPC 함수
CREATE TABLE IF NOT EXISTS public.meetings (
  meeting_id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '회의 기록',
  meeting_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status TEXT NOT NULL DEFAULT 'recording' CHECK (status IN ('recording', 'paused', 'completed')),
  active_device_id TEXT DEFAULT NULL,
  device_label TEXT DEFAULT NULL,
  last_heartbeat_at TIMESTAMPTZ DEFAULT NOW(),
  duration_seconds INTEGER DEFAULT 0,
  transcript TEXT DEFAULT '',
  segments JSONB DEFAULT '[]'::jsonb,
  memo TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meetings_date ON public.meetings (meeting_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_meetings_status ON public.meetings (status);

ALTER TABLE public.meetings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow authenticated users to read/write meetings" ON public.meetings;
CREATE POLICY "Allow authenticated users to read/write meetings"
  ON public.meetings
  TO authenticated
  USING (true)
  WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.append_meeting_segment(
  p_meeting_id UUID,
  p_seq INTEGER,
  p_time_label TEXT,
  p_text TEXT,
  p_duration INTEGER,
  p_device_id TEXT DEFAULT NULL
)
RETURNS public.meetings
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
DECLARE
  v_row public.meetings;
  v_segments JSONB;
  v_new_seg JSONB;
  v_transcript TEXT;
BEGIN
  SELECT * INTO v_row FROM public.meetings WHERE meeting_id = p_meeting_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Meeting not found: %', p_meeting_id;
  END IF;

  v_segments := COALESCE(v_row.segments, '[]'::jsonb);

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_segments) AS elem
    WHERE (elem->>'seq')::INTEGER = p_seq
  ) AND COALESCE(BTRIM(p_text), '') <> '' THEN
    v_new_seg := jsonb_build_object(
      'seq', p_seq,
      'time', p_time_label,
      'text', BTRIM(p_text)
    );
    v_segments := (
      SELECT COALESCE(jsonb_agg(elem ORDER BY (elem->>'seq')::INTEGER ASC), '[]'::jsonb)
      FROM (
        SELECT elem FROM jsonb_array_elements(v_segments) AS elem
        UNION ALL
        SELECT v_new_seg AS elem
      ) sub
    );
  END IF;

  SELECT COALESCE(string_agg('[' || (elem->>'time') || '] ' || (elem->>'text'), E'\n\n' ORDER BY (elem->>'seq')::INTEGER ASC), '')
    INTO v_transcript
    FROM jsonb_array_elements(v_segments) AS elem;

  UPDATE public.meetings
     SET segments = v_segments,
         transcript = v_transcript,
         duration_seconds = GREATEST(COALESCE(duration_seconds, 0), COALESCE(p_duration, 0)),
         active_device_id = COALESCE(p_device_id, active_device_id),
         last_heartbeat_at = NOW(),
         updated_at = NOW()
   WHERE meeting_id = p_meeting_id
   RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;
