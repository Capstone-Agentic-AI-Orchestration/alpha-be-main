-- A website inquiry waits as 'unconfirmed' until its sender types the 6-digit
-- code emailed to them (or opens the link in that email). Only then does it
-- become 'pending' and reach the PM inbox, so every inquiry a PM sees has an
-- email address its sender has proven they can read.
-- Additive: existing inquiries keep their status; email_confirmed_at stays null
-- for everything submitted before this change.

alter table alpha_private.ticket_central_intakes
  add column email_confirmed_at timestamptz,
  drop constraint ticket_central_intakes_state_check,
  add constraint ticket_central_intakes_state_check check (
    (status in ('pending', 'awaiting_client', 'unconfirmed') and accepted_by is null and accepted_workspace_id is null
      and accepted_ticket_id is null and acceptance_operation_id is null and accepted_at is null
      and declined_by is null and declined_workspace_id is null and decline_operation_id is null
      and declined_at is null and decline_reason is null)
    or (status = 'accepted' and accepted_by is not null and accepted_workspace_id is not null
      and accepted_ticket_id is not null and acceptance_operation_id is not null and accepted_at is not null
      and declined_by is null and declined_workspace_id is null and decline_operation_id is null
      and declined_at is null and decline_reason is null)
    or (status = 'declined' and accepted_by is null and accepted_workspace_id is null
      and accepted_ticket_id is null and acceptance_operation_id is null and accepted_at is null
      and declined_by is not null and declined_workspace_id is not null and decline_operation_id is not null
      and declined_at is not null)),
  add constraint ticket_central_intakes_unconfirmed_kind_check
    check (status <> 'unconfirmed' or kind = 'public_inquiry');

-- One open code per unconfirmed inquiry. Codes and the submitting browser's
-- token are stored only as keyed hashes.
create table alpha_private.ticket_central_intake_confirmations (
  organization_key text not null,
  intake_id text not null,
  browser_token_hash char(64) not null check (browser_token_hash ~ '^[a-f0-9]{64}$'),
  code_hash char(64) not null check (code_hash ~ '^[a-f0-9]{64}$'),
  code_expires_at timestamptz not null,
  failed_attempts integer not null default 0 check (failed_attempts >= 0),
  sends integer not null default 1 check (sends >= 1),
  email_changes integer not null default 0 check (email_changes >= 0),
  last_sent_at timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null,
  primary key (organization_key, intake_id),
  foreign key (organization_key, intake_id)
    references alpha_private.ticket_central_intakes(organization_key, id) on delete cascade
);
create unique index ticket_central_intake_confirmations_token_idx
  on alpha_private.ticket_central_intake_confirmations(browser_token_hash);
alter table alpha_private.ticket_central_intake_confirmations enable row level security;
revoke all on alpha_private.ticket_central_intake_confirmations from public, anon, authenticated;

alter table alpha_private.ticket_central_intake_events
  drop constraint ticket_central_intake_events_event_type_check,
  drop constraint ticket_central_intake_events_actor_check,
  add constraint ticket_central_intake_events_event_type_check check (
    event_type in ('inquiry_received','project_proposal_received','inquiry_accepted','inquiry_declined',
      'proposal_clarification_requested','proposal_clarification_replied','inquiry_email_corrected',
      'inquiry_email_confirmed')),
  add constraint ticket_central_intake_events_actor_check check (
    (event_type in ('inquiry_received', 'inquiry_email_confirmed') and actor_kind = 'anonymous' and actor_id is null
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
