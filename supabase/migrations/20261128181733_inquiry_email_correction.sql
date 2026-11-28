-- A PM can fix a mistyped email on a website inquiry. The correction is kept in
-- the inquiry's history with the address the sender originally typed. It is
-- recorded before acceptance (no ticket yet) or after it (the request's ticket).
-- Additive only: every event allowed before stays allowed.

alter table alpha_private.ticket_central_intake_events
  drop constraint ticket_central_intake_events_event_type_check,
  drop constraint ticket_central_intake_events_actor_check,
  add constraint ticket_central_intake_events_event_type_check check (
    event_type in ('inquiry_received','project_proposal_received','inquiry_accepted','inquiry_declined',
      'proposal_clarification_requested','proposal_clarification_replied','inquiry_email_corrected')),
  add constraint ticket_central_intake_events_actor_check check (
    (event_type = 'inquiry_received' and actor_kind = 'anonymous' and actor_id is null
      and workspace_id is null and ticket_id is null)
    or (event_type = 'project_proposal_received' and actor_kind = 'client' and actor_id is not null
      and workspace_id is null and ticket_id is null)
    or (event_type = 'inquiry_accepted' and actor_kind = 'pm' and actor_id is not null
      and workspace_id is not null and ticket_id is not null)
    or (event_type = 'inquiry_declined' and actor_kind = 'pm' and actor_id is not null
      and workspace_id is not null and ticket_id is null)
    or (event_type = 'proposal_clarification_requested' and actor_kind = 'pm' and actor_id is not null
      and workspace_id is not null and ticket_id is null)
    or (event_type = 'proposal_clarification_replied' and actor_kind = 'client' and actor_id is not null
      and workspace_id is null and ticket_id is null)
    or (event_type = 'inquiry_email_corrected' and actor_kind = 'pm' and actor_id is not null
      and workspace_id is not null)
  );
