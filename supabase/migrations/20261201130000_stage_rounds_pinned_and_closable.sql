-- Feedback rounds keep the exact build they were opened on, and the PM can
-- close a round the client never sent (follows 20261126120000_client_project_stage_requests.sql).
--
-- build: the verified UAT build the round was opened on (repository, branch,
--   deployment id, commit and its per-deployment URL). Null only for rounds
--   opened before this change.
-- closed: a round the PM closed before the client sent it. It never counts,
--   is never extra, and frees the thread to share the next build.
--
-- Stage events gain 'round_closed' and 'request_completed' (a "will do"
-- change request marked done).

alter table alpha_private.client_project_revision_rounds
  add column build jsonb check (build is null or jsonb_typeof(build) = 'object'),
  add column closed_at timestamptz;

-- Replace the status checks that do not know about closed rounds. They were
-- created without names, so find them by definition.
do $$
declare
  item record;
begin
  for item in
    select conname from pg_constraint
    where conrelid = 'alpha_private.client_project_revision_rounds'::regclass and contype = 'c'
      and (pg_get_constraintdef(oid) ilike '%status%open%submitted%classified%'
        or pg_get_constraintdef(oid) ilike '%status = ''open''%submitted_at IS NULL%')
  loop
    execute format('alter table alpha_private.client_project_revision_rounds drop constraint %I', item.conname);
  end loop;
end $$;

alter table alpha_private.client_project_revision_rounds
  add constraint client_project_revision_rounds_status_check
    check (status in ('open','submitted','classified','closed')),
  -- A round is unsent while open, and a closed round was never sent.
  add constraint client_project_revision_rounds_unsent_check
    check ((status in ('open','closed')) = (submitted_at is null)),
  add constraint client_project_revision_rounds_closed_check
    check ((status = 'closed') = (closed_at is not null)),
  add constraint client_project_revision_rounds_closed_free_check
    check (status <> 'closed' or (counts is null and not extra));

alter table alpha_private.client_project_stage_events drop constraint client_project_stage_events_action_check;
alter table alpha_private.client_project_stage_events add constraint client_project_stage_events_action_check check (action in (
  'stage_set','poc_completed','development_started','poc_published','poc_changes_requested','poc_approved',
  'contract_issued','contract_voided','contract_signed','contract_countersigned',
  'build_shared','round_submitted','round_classified','round_closed',
  'request_made','request_answered','request_completed',
  'final_delivered','final_accepted'));
