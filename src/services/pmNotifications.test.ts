import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';

import { createTestDatabase, sqlFor } from '../store/testDatabase.js';
import type { TransactionalSql } from '../store/database.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { newTicketWorkflow } from '../ticketing/workflow.js';
import { PmNotifications } from './pmNotifications.js';

/* The PM bell's "client created their account" notices, on the full migration schema. */

const subject = (userId: string): TicketSubject =>
  ({ kind: 'internal', userId, authentication: { kind: 'verified_github_bearer', verificationId: 'verified' } });
const pm = subject('pm');
const otherPm = subject('pm-2');
let pg: PGlite;
let db: TransactionalSql;
let notices: PmNotifications;

async function activated(input: { ticket: string; client: string; contact: string; invitation: string; minutesAgo: number; status?: string }) {
  const state = newTicketWorkflow(input.ticket, 'workspace-a', input.client);
  await db.query(`insert into alpha_private.tickets(id,workspace_id,reference,title,description,client_safe_company_label,source,status,version,
      workflow_state,client_user_id,contact_id,created_at,client_updated_at,internal_updated_at)
    values ($1,'workspace-a',$1,'Request','Description','Client','authenticated_client',$2,0,$3,$4,$5,now(),now(),now())
    on conflict do nothing`, [input.ticket, state.status, JSON.stringify(state), input.client, input.contact]);
  const consumed = (input.status ?? 'consumed') === 'consumed';
  await db.query(`insert into alpha_private.ticket_invitations(id,workspace_id,ticket_id,contact_binding_id,secret_hash,status,created_at,expires_at,consumed_at)
    values ($1,'workspace-a',$2,$3,$4,$5,now() - make_interval(mins => $6 + 60),now() + interval '7 days',
      case when $7 then now() - make_interval(mins => $6) end)`,
  [input.invitation, input.ticket, input.contact, createHash('sha256').update(input.invitation).digest('hex'),
    input.status ?? 'consumed', input.minutesAgo, consumed]);
}

beforeAll(async () => {
  pg = await createTestDatabase();
  db = { ...sqlFor(pg), transaction: work => pg.transaction(tx => work(sqlFor(tx as unknown as PGlite))) };
  notices = new PmNotifications(db);
}, 60000);
afterAll(async () => { await pg?.close(); });
beforeEach(async () => {
  await pg.exec('truncate public.workspaces cascade');
  await db.query(`insert into public.workspaces(id,name,slug,status,settings_json) values ('workspace-a','A','a','active','{"ticketing_write_mode":"enabled"}')`);
  await db.query(`insert into public.workspace_members(id,workspace_id,user_id,role) values
    ('m1','workspace-a','pm','pm'),('m2','workspace-a','pm-2','pm'),('m3','workspace-a','dev','dev')`);
  await db.query(`insert into alpha_private.ticket_contacts(id,workspace_id,full_name,company,email_verified) values
    ('contact-ana','workspace-a','Ana Cruz','Resort Co',true),
    ('contact-ben','workspace-a','  ','Ben Bakery',true),
    ('contact-old','workspace-a','Old Client',null,true),
    ('contact-gone','workspace-a','Removed Client',null,true),
    ('contact-new','workspace-a','Not Yet',null,false)`);
  await db.query(`insert into alpha_private.ticket_service_grants(id,workspace_id,client_user_id,status,display_name,write_mode) values
    ('g-ana','workspace-a','client-ana','active','Client portal','enabled'),
    ('g-ben','workspace-a','client-ben','active','Client portal','enabled'),
    ('g-old','workspace-a','client-old','active','Client portal','enabled'),
    ('g-gone','workspace-a','client-gone','revoked','Client portal','enabled')`);
  await db.query(`update alpha_private.ticket_service_grants set revoked_at = now() where id = 'g-gone'`);

  await activated({ ticket: 't-ana-1', client: 'client-ana', contact: 'contact-ana', invitation: 'inv-ana-1', minutesAgo: 30 });
  // Ana invited again on a second request: her account already existed.
  await activated({ ticket: 't-ana-2', client: 'client-ana', contact: 'contact-ana', invitation: 'inv-ana-2', minutesAgo: 5 });
  await activated({ ticket: 't-ben', client: 'client-ben', contact: 'contact-ben', invitation: 'inv-ben', minutesAgo: 90 });
  await activated({ ticket: 't-old', client: 'client-old', contact: 'contact-old', invitation: 'inv-old', minutesAgo: 60 * 24 * 40 });
  await activated({ ticket: 't-gone', client: 'client-gone', contact: 'contact-gone', invitation: 'inv-gone', minutesAgo: 10 });
  await activated({ ticket: 't-new', client: 'client-new', contact: 'contact-new', invitation: 'inv-new', minutesAgo: 1, status: 'pending' });
});

describe('PM notices for client accounts', () => {
  it("lists each client's first activation in the last 30 days, newest first", async () => {
    const items = await notices.list('workspace-a', pm);
    expect(items.map(item => [item.id, item.clientName, item.clientKey, item.kind === 'client_account_created' ? item.ticketId : null])).toEqual([
      ['client-account:inv-ana-1', 'Ana Cruz', 'client:client-ana', 't-ana-1'],
      // No name on the contact: the company stands in.
      ['client-account:inv-ben', 'Ben Bakery', 'client:client-ben', 't-ben'],
    ]);
    expect(items.every(item => item.kind === 'client_account_created' && !item.read && !item.archived)).toBe(true);
  });

  it('keeps read and archive marks for each project manager separately', async () => {
    await notices.markRead('workspace-a', pm, 'client-account:inv-ana-1');
    await notices.archive('workspace-a', pm, 'client-account:inv-ben');
    const mine = await notices.list('workspace-a', pm);
    expect(mine.map(item => [item.id, item.read, item.archived])).toEqual([
      ['client-account:inv-ana-1', true, false],
      ['client-account:inv-ben', true, true],
    ]);
    expect((await notices.list('workspace-a', otherPm)).every(item => !item.read && !item.archived)).toBe(true);
    // Reading an archived notice again leaves it archived.
    await notices.markRead('workspace-a', pm, 'client-account:inv-ben');
    expect((await notices.list('workspace-a', pm))[1]).toMatchObject({ read: true, archived: true });
  });

  it('marks every visible notice read at once', async () => {
    await notices.markAllRead('workspace-a', otherPm);
    expect((await notices.list('workspace-a', otherPm)).every(item => item.read && !item.archived)).toBe(true);
    expect((await notices.list('workspace-a', pm)).some(item => item.read)).toBe(false);
  });

  it('refuses notices that are not in the list', async () => {
    for (const id of ['client-account:inv-ana-2', 'client-account:inv-gone', 'client-account:inv-old', 'client-account:inv-new',
      'client-account:missing', 'inv-ana-1', 'client-account:../x', 42]) {
      await expect(notices.markRead('workspace-a', pm, id)).rejects.toMatchObject({ status: 404 });
    }
  });

  it('is only for project managers in the workspace', async () => {
    await expect(notices.list('workspace-a', subject('dev'))).rejects.toMatchObject({ status: 404 });
    await expect(notices.list('workspace-a', subject('stranger'))).rejects.toMatchObject({ status: 404 });
    await expect(notices.markAllRead('workspace-a', subject('dev'))).rejects.toMatchObject({ status: 404 });
  });
});

describe('PM notices for client stage actions', () => {
  /** Ana's request is linked to a project she can see, so her stage events reach the bell. */
  async function anaProject() {
    await db.query(`insert into public.projects(id,workspace_id,name,key,status) values ('project-a','workspace-a','Booking Site','BOO','active')`);
    await db.query(`update alpha_private.tickets set project_id='project-a',project_display_name='Booking Site',project_client_visible=true where id='t-ana-1'`);
    await db.query(`insert into alpha_private.ticket_client_grants(workspace_id,ticket_id,client_user_id,active) values ('workspace-a','t-ana-1','client-ana',true)
      on conflict do nothing`);
  }
  let event = 0;
  async function stageEvent(actor: 'client' | 'pm', action: string, metadata: Record<string, unknown> = {}, body: string | null = null) {
    event += 1;
    await db.query(`insert into alpha_private.client_project_stage_events(workspace_id,project_id,client_user_id,id,actor_kind,actor_id,action,body,metadata,
        operation_id,fingerprint,receipt,created_at)
      values ('workspace-a','project-a','client-ana',$1,$2,$3,$4,$5,$6::jsonb,$1,$7,'{}'::jsonb,now() - make_interval(mins => $8))`,
    [`ev-${event}`, actor, actor === 'client' ? 'client-ana' : 'pm', action, body, JSON.stringify(metadata), 'e'.repeat(64), 10 - event]);
    return `stage-event:ev-${event}`;
  }

  it("lists a client's stage actions that need the PM, with what they did", async () => {
    await anaProject();
    const round = await stageEvent('client', 'round_submitted', { number: 2, extra: true });
    await stageEvent('pm', 'build_shared', { number: 3 });
    const approved = await stageEvent('client', 'poc_approved', { number: 1, name: 'Ana Cruz' });
    const asked = await stageEvent('client', 'request_made', {}, 'Gift cards\n\nFor the holidays');
    const items = (await notices.list('workspace-a', pm)).filter(item => item.kind === 'client_stage_action');
    expect(items.map(item => [item.id, item.clientName, item.kind === 'client_stage_action' ? [item.projectName, item.label] : null])).toEqual([
      [asked, 'Ana Cruz', ['Booking Site', 'asked for new work: Gift cards']],
      [approved, 'Ana Cruz', ['Booking Site', 'approved POC mockup v1']],
      [round, 'Ana Cruz', ['Booking Site', 'sent feedback round 2 (an extra round)']],
    ]);
    await notices.markRead('workspace-a', pm, round);
    const after = await notices.list('workspace-a', pm);
    expect(after.find(item => item.id === round)?.read).toBe(true);
    expect((await notices.list('workspace-a', otherPm)).find(item => item.id === round)?.read).toBe(false);
  });

  it('drops stage actions on a project the client can no longer see', async () => {
    await anaProject();
    const round = await stageEvent('client', 'round_submitted', { number: 1 });
    await db.query(`update alpha_private.tickets set project_client_visible=false where id='t-ana-1'`);
    expect((await notices.list('workspace-a', pm)).some(item => item.id === round)).toBe(false);
    await expect(notices.markRead('workspace-a', pm, round)).rejects.toMatchObject({ status: 404 });
  });

  /** Ana approves the shared UAT build: the approval is a UAT round and event, not a stage event. */
  async function releaseApproval(id: string, minutesAgo: number) {
    await db.query(`insert into alpha_private.client_uat_rounds(workspace_id,project_id,client_user_id,id,number,title,build,build_key,created_by)
      values ('workspace-a','project-a','client-ana',$1,(select coalesce(max(number),0)+1 from alpha_private.client_uat_rounds),
        'Approved for release','{"frontend":{"branch":"uat"}}'::jsonb,'key','client-ana')`, [`round-${id}`]);
    await db.query(`insert into alpha_private.client_uat_events(workspace_id,project_id,client_user_id,round_id,id,actor_kind,actor_id,action,
        operation_id,fingerprint,receipt,created_at)
      values ('workspace-a','project-a','client-ana',$2,$1,'client','client-ana','release_approved',$1,'f','{}'::jsonb,now() - make_interval(mins => $3))`,
    [id, `round-${id}`, minutesAgo]);
    return `release-approval:${id}`;
  }

  it('tells the PM when a client approves the shared build for release, among the stage actions', async () => {
    await anaProject();
    const round = await stageEvent('client', 'round_submitted', { number: 1 });
    const approved = await releaseApproval('uat-ev-1', 1);
    const items = (await notices.list('workspace-a', pm)).filter(item => item.kind !== 'client_account_created');
    expect(items.map(item => [item.id, item.kind, item.clientName, 'projectName' in item ? item.projectName : null])).toEqual([
      [approved, 'client_release_approved', 'Ana Cruz', 'Booking Site'],
      [round, 'client_stage_action', 'Ana Cruz', 'Booking Site'],
    ]);
    await notices.archive('workspace-a', pm, approved);
    expect((await notices.list('workspace-a', pm)).find(item => item.id === approved)).toMatchObject({ read: true, archived: true });
  });

  it('drops release approvals on a project the client can no longer see', async () => {
    await anaProject();
    const approved = await releaseApproval('uat-ev-2', 1);
    await db.query(`update alpha_private.tickets set project_client_visible=false where id='t-ana-1'`);
    expect((await notices.list('workspace-a', pm)).some(item => item.id === approved)).toBe(false);
  });
});
