import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { createTestDatabase, sqlFor } from '../store/testDatabase.js';
import type { TransactionalSql } from '../store/database.js';
import type { TicketSubject } from '../store/ticketCommandStore.js';
import { newTicketWorkflow } from '../ticketing/workflow.js';
import { PostgresClientProjectPortal } from './clientProjectPortal.js';
import { ClientProjectConversation } from './clientProjectConversation.js';
import { ClientProjectStages } from './clientProjectStages.js';
import { pinnedBuildHash } from '../store/clientProjectStageStore.js';
import { contentHash } from './projectStageRules.js';

export const client: TicketSubject = { kind: 'client', userId: 'client-a', sessionId: 'a'.repeat(64) };
export const other: TicketSubject = { kind: 'client', userId: 'client-b', sessionId: 'b'.repeat(64) };
export const pm: TicketSubject = { kind: 'internal', userId: 'pm', authentication: { kind: 'verified_github_bearer', verificationId: 'verified' } };
const target = { workspaceId: 'workspace-a', projectId: 'project-a' };
let pg: PGlite;
let db: TransactionalSql;
let stages: ClientProjectStages;
let conversation: ClientProjectConversation;
let portal: PostgresClientProjectPortal;
let op = 0;
const cmd = (extra: Record<string, unknown> = {}) => ({ schemaVersion: 1, operationId: `op-${++op}`, ...extra });
/** The project's current verified UAT deployment, as the hosting provider reports it. */
let uat = { url: 'https://project-a-dpl1.vercel.app', deploymentId: 'dpl_1', commitSha: 'a'.repeat(40) };
/** The project's live UAT API deployments (none: a frontend-only project). */
let api: Array<{ url: string; deploymentId: string; commitSha: string }> = [];
const builds = {
  resolve: async () => ({ frontend: { repository: 'org/project-a', branch: 'uat' as const, ...uat },
    backends: api.map(part => ({ repository: 'org/project-a-api', branch: 'uat' as const, ...part })),
    verifiedAt: '2026-12-01T00:00:00.000Z', embeddable: true, reason: null }),
};
/** The PM shares the current UAT build as the project's preview. */
async function sharePreview() {
  await db.query(`insert into alpha_private.client_project_previews(workspace_id,project_id,repository,branch,url,updated_by)
    values ('workspace-a','project-a','org/project-a','uat',$1,'pm')
    on conflict(workspace_id,project_id) do update set url=excluded.url`, [uat.url]);
}
async function ticket(id: string, user: string, project = 'project-a') {
  const state = { ...newTicketWorkflow(id, 'workspace-a', user), projectId: project, status: 'received' };
  await db.query(`insert into alpha_private.tickets(id,workspace_id,reference,title,description,client_safe_company_label,source,status,version,
    workflow_state,client_user_id,project_id,project_display_name,project_client_visible,created_at,client_updated_at,internal_updated_at)
    values ($1,'workspace-a',$1,'Request','Details','Client','authenticated_client','received',0,$2,$3,$4,'Project A',true,now(),now(),now())`,
  [id, JSON.stringify(state), user, project]);
  await db.query(`insert into alpha_private.ticket_client_grants(workspace_id,ticket_id,client_user_id,active) values ('workspace-a',$1,$2,true)`, [id, user]);
}

beforeAll(async () => {
  pg = await createTestDatabase();
  db = { ...sqlFor(pg), transaction: work => pg.transaction(tx => work(sqlFor(tx as unknown as PGlite))) };
  portal = new PostgresClientProjectPortal(db);
  stages = new ClientProjectStages(db, portal, builds);
  conversation = new ClientProjectConversation(db, portal);
}, 60000);
afterAll(async () => { await pg?.close(); });
beforeEach(async () => {
  await pg.exec('truncate public.workspaces cascade');
  await pg.exec('delete from alpha_private.ticket_client_sessions');
  await db.query(`insert into public.workspaces(id,name,slug,status,settings_json) values
    ('workspace-a','A','a','active','{"ticketing_write_mode":"enabled"}')`);
  await db.query(`insert into public.workspace_members(id,workspace_id,user_id,role) values ('member','workspace-a','pm','pm')`);
  await db.query(`insert into public.projects(id,workspace_id,name,key,status) values ('project-a','workspace-a','Project A','A','active')`);
  for (const [user, session] of [['client-a', 'a'.repeat(64)], ['client-b', 'b'.repeat(64)]]) {
    await db.query(`insert into alpha_private.ticket_service_grants(id,workspace_id,client_user_id,status,display_name,write_mode)
      values ($1,'workspace-a',$2,'active','Client '||$2,'enabled')`, [user, user]);
    await db.query(`insert into alpha_private.ticket_client_sessions(session_id_hash,client_user_id,csrf_hash,created_at,expires_at)
      values ($1,$2,$3,now()-interval '1 minute',now()+interval '1 day')`, [session, user, 'c'.repeat(64)]);
  }
  await ticket('t-1', 'client-a');
  uat = { url: 'https://project-a-dpl1.vercel.app', deploymentId: 'dpl_1', commitSha: 'a'.repeat(40) };
  api = [];
  await sharePreview();
});

/** The PM shares a POC mockup and the client approves it. */
async function approvedPoc() {
  const shared = await stages.publishPoc(target, pm, cmd({ note: 'The whole concept' }), 'client-a');
  const mockup = shared.stage.pocMockups[0]!;
  return stages.approvePoc(target, client, mockup.id, cmd({ buildHash: mockup.buildHash, fullName: 'Juan Dela Cruz', consent: true }));
}

describe('project stages: POC', () => {
  it('starts a new conversation in the POC stage, waiting on the PM to share a mockup', async () => {
    const summary = await stages.summary(target, client);
    expect(summary).toMatchObject({ stage: 'poc', revisionLimit: 3, revisionsUsed: 0, contract: null, pocMockups: [],
      nextAction: { who: 'pm', kind: 'share_poc' } });
    expect('clientId' in summary).toBe(false);
    expect((await stages.summary(target, pm, 'client-a')).clientId).toBe('client-a');
  });

  it('shares the verified preview as a pinned mockup the client approves or sends back, as often as needed', async () => {
    await db.query(`delete from alpha_private.client_project_previews`);
    await expect(stages.publishPoc(target, pm, cmd(), 'client-a')).rejects.toMatchObject({ code: 'preview_not_shared' });
    await sharePreview();
    await expect(stages.publishPoc(target, client, cmd())).rejects.toMatchObject({ code: 'stage_action_not_allowed' });

    let shared = await stages.publishPoc(target, pm, cmd({ note: 'First look' }), 'client-a');
    expect(shared.stage.pocMockups[0]).toMatchObject({ number: 1, status: 'published', note: 'First look',
      build: { repository: 'org/project-a', deploymentId: 'dpl_1', commitSha: 'a'.repeat(40), url: uat.url } });
    expect(shared.stage.nextAction).toMatchObject({ who: 'client', kind: 'review_poc', label: 'Review POC mockup v1' });
    // Changes are unlimited: each round of changes leads to a new version.
    for (let round = 1; round <= 4; round += 1) {
      const current = shared.stage.pocMockups[0]!;
      await expect(stages.requestPocChanges(target, client, current.id, cmd({ note: ' ' }))).rejects.toMatchObject({ code: 'invalid_stage_input' });
      const changed = await stages.requestPocChanges(target, client, current.id, cmd({ note: `Change ${round}` }));
      expect(changed.stage.nextAction).toMatchObject({ who: 'pm', kind: 'share_poc' });
      shared = await stages.publishPoc(target, pm, cmd(), 'client-a');
    }
    const latest = shared.stage.pocMockups[0]!;
    expect(latest.number).toBe(5);
    expect(shared.stage.pocMockups.slice(1).map(item => item.status)).toEqual(['superseded', 'superseded', 'superseded', 'superseded']);
    expect(shared.stage.revisionsUsed).toBe(0);

    await expect(stages.approvePoc(target, client, latest.id, cmd({ buildHash: 'f'.repeat(64), fullName: 'Juan Dela Cruz', consent: true })))
      .rejects.toMatchObject({ code: 'poc_changed' });
    const approved = await stages.approvePoc(target, client, latest.id, cmd({ buildHash: latest.buildHash, fullName: 'Juan Dela Cruz', consent: true }));
    expect(approved.stage.pocMockups[0]).toMatchObject({ status: 'approved', approvedName: 'Juan Dela Cruz' });
    expect(approved.stage.nextAction).toMatchObject({ who: 'pm', kind: 'start_development' });
    const events = (await conversation.timeline(target, pm, 'client-a')).items.filter(item => item.kind === 'stage_event');
    expect(events.at(-1)?.stage).toMatchObject({ action: 'poc_approved', number: 5, name: 'Juan Dela Cruz' });
  });

  it('records the UAT API deployment each mockup was shared with, and approval covers it', async () => {
    api = [{ url: 'https://project-a-api-uat.onrender.com', deploymentId: 'dep_1', commitSha: 'c'.repeat(40) }];
    const first = (await stages.publishPoc(target, pm, cmd(), 'client-a')).stage.pocMockups[0]!;
    expect(first.build.backends).toEqual([
      { repository: 'org/project-a-api', deploymentId: 'dep_1', commitSha: 'c'.repeat(40), url: 'https://project-a-api-uat.onrender.com' }]);

    // Same frontend, newer API: a new version with a different hash.
    api = [{ ...api[0]!, deploymentId: 'dep_2', commitSha: 'd'.repeat(40) }];
    await stages.requestPocChanges(target, client, first.id, cmd({ note: 'Fix the totals' }));
    const second = (await stages.publishPoc(target, pm, cmd(), 'client-a')).stage.pocMockups[0]!;
    expect(second.build.backends?.[0]).toMatchObject({ deploymentId: 'dep_2', commitSha: 'd'.repeat(40) });
    expect(second.build.deploymentId).toBe('dpl_1');
    expect(pinnedBuildHash(second.build, { number: 2, note: '' })).toBe(second.buildHash);
    expect(pinnedBuildHash({ ...second.build, backends: first.build.backends }, { number: 2, note: '' })).not.toBe(second.buildHash);
  });

  it('hashes a build pinned before backends were recorded as it always did', () => {
    const legacy = { repository: 'org/project-a', branch: 'uat' as const, deploymentId: 'dpl_1', commitSha: 'a'.repeat(40),
      url: 'https://project-a-dpl1.vercel.app', verifiedAt: '2026-12-01T00:00:00.000Z' };
    expect(pinnedBuildHash(legacy, { number: 1, note: '' })).toBe(contentHash({
      build: { repository: legacy.repository, deploymentId: legacy.deploymentId, commitSha: legacy.commitSha, url: legacy.url }, number: 1, note: '' }));
  });

  it('lets only the PM start development, once, after the client approves a mockup, with three rounds', async () => {
    await expect(stages.startDevelopment(target, client, cmd())).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
    await expect(stages.startDevelopment(target, pm, cmd(), 'client-a')).rejects.toMatchObject({ code: 'poc_not_approved' });
    await approvedPoc();
    // An older frontend may still send a round count: it is ignored.
    const start = cmd({ revisionLimit: 5 });
    const result = await stages.startDevelopment(target, pm, start, 'client-a');
    expect(result.receipt).toMatchObject({ action: 'development_started', refId: null });
    expect(result.stage).toMatchObject({ stage: 'development', revisionLimit: 3, revisionsUsed: 0, contract: null,
      nextAction: { who: 'pm', kind: 'share_build' } });
    // A repeated request returns the same receipt.
    expect((await stages.startDevelopment(target, pm, start, 'client-a')).receipt).toEqual(result.receipt);
    expect((await stages.operation(target, pm, start.operationId, 'client-a')).receipt).toEqual(result.receipt);
    await expect(stages.startDevelopment(target, pm, cmd(), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
    await expect(stages.publishPoc(target, pm, cmd(), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
    expect((await stages.summary(target, client)).stage).toBe('development');
  });

  it('shows the POC and the start of development in the project conversation for both sides', async () => {
    await approvedPoc();
    await stages.startDevelopment(target, pm, cmd(), 'client-a');
    const items = (await conversation.timeline(target, client)).items.filter(item => item.kind === 'stage_event');
    expect(items.map(item => [item.author, item.stage?.action])).toEqual([
      ['pm', 'poc_published'], ['client', 'poc_approved'], ['pm', 'development_started']]);
    expect((await conversation.timeline(target, pm, 'client-a')).items.some(item => item.stage?.action === 'development_started')).toBe(true);
  });

  it('keeps each client’s stage to that client', async () => {
    await ticket('t-b', 'client-b');
    await approvedPoc();
    await stages.startDevelopment(target, pm, cmd(), 'client-a');
    expect((await stages.summary(target, other)).stage).toBe('poc');
    await expect(stages.summary({ ...target, projectId: 'project-x' }, client)).rejects.toMatchObject({ status: 404 });
    await expect(stages.summary(target, pm)).rejects.toMatchObject({ code: 'project_thread_client_required' });
  });

  it('refuses writes while ticket writes are off', async () => {
    await db.query(`update public.workspaces set settings_json='{"ticketing_write_mode":"disabled"}'`);
    await expect(stages.startDevelopment(target, pm, cmd(), 'client-a')).rejects.toMatchObject({ status: 503 });
  });

  it('lets the PM choose where a project that predates stages starts, once', async () => {
    await db.query(`insert into alpha_private.client_project_stages(workspace_id,project_id,client_user_id,stage)
      values ('workspace-a','project-a','client-a','unset')`);
    expect((await stages.summary(target, client)).nextAction).toMatchObject({ who: 'pm', kind: 'set_stage' });
    await expect(stages.setStartingStage(target, client, cmd({ stage: 'development' }))).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
    const result = await stages.setStartingStage(target, pm, cmd({ stage: 'development', revisionsUsed: 2 }), 'client-a');
    expect(result.stage).toMatchObject({ stage: 'development', revisionsUsed: 2, revisionLimit: 3 });
    await expect(stages.setStartingStage(target, pm, cmd({ stage: 'poc' }), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
  });

  it('puts the stage on the client’s project list', async () => {
    const { items } = await portal.projects(client);
    expect(items[0]?.stage).toMatchObject({ stage: 'poc', label: 'Proof of concept', waitingOn: 'pm' });
  });
});

describe('project stages: contracts from before signing moved offline', () => {
  /** A thread left in the old in-app Contract stage, with an issued contract the client never signed. */
  async function leftInContractStage() {
    await db.query(`insert into alpha_private.client_project_stages(workspace_id,project_id,client_user_id,stage)
      values ('workspace-a','project-a','client-a','contract')`);
    await db.query(`insert into alpha_private.client_project_contracts(workspace_id,project_id,client_user_id,id,status,terms,content_hash,
        created_by,issued_by,issued_at) values ('workspace-a','project-a','client-a','contract-1','issued',$1::jsonb,$2,'pm','pm',now())`,
    [JSON.stringify(contractTerms), 'c'.repeat(64)]);
  }
  const contractTerms = { projectName: 'Project A', clientName: 'Client', deliverables: [], revisionLimit: 3, clauses: [], notes: '',
    scope: { title: 'Booking site', summary: 'Book a table' } };

  it('treats a project left in the Contract stage as ready to start development, with nothing to sign', async () => {
    await leftInContractStage();
    const before = await stages.summary(target, client);
    expect(before).toMatchObject({ stage: 'contract', stageLabel: 'Proof of concept', contract: null, nextAction: { who: 'pm', kind: 'start_development' } });
    // Its POC was approved in writing before mockups existed: no mockup is needed.
    const result = await stages.startDevelopment(target, pm, cmd(), 'client-a');
    expect(result.stage).toMatchObject({ stage: 'development', revisionLimit: 3, contract: null });
  });

  it('still shows a contract that was countersigned in Alpha, read-only', async () => {
    await db.query(`insert into alpha_private.client_project_stages(workspace_id,project_id,client_user_id,stage)
      values ('workspace-a','project-a','client-a','development')`);
    await db.query(`insert into alpha_private.client_project_contracts(workspace_id,project_id,client_user_id,id,status,terms,content_hash,
        created_by,issued_by,issued_at,client_signed_name,client_signed_at,client_signed_hash,pm_signed_by,pm_signed_name,pm_signed_at)
      values ('workspace-a','project-a','client-a','contract-1','countersigned',$1::jsonb,$2,'pm','pm',now(),'Juan Dela Cruz',now(),$2,'pm','Pat PM',now())`,
    [JSON.stringify(contractTerms), 'c'.repeat(64)]);
    for (const reader of [await stages.summary(target, client), await stages.summary(target, pm, 'client-a')]) {
      expect(reader.contract).toMatchObject({ id: 'contract-1', status: 'countersigned', clientSignedName: 'Juan Dela Cruz', pmSignedName: 'Pat PM' });
    }
  });
});

/** A thread whose mockup was approved and contract signed in person: the development stage, with its three rounds. */
async function toDevelopmentStage() {
  await approvedPoc();
  await stages.startDevelopment(target, pm, cmd(), 'client-a');
}

/** The final delivery's build hash, as the client's acceptance dialog sends it. */
async function finalHash() {
  return (await stages.summary(target, client)).final!.buildHash!;
}

/** Share a build, send one round of notes, and label them; returns the round's summary entry. */
async function feedbackRound(notes: string[], labels: Array<'revision' | 'fix' | 'out_of_scope'>) {
  const shared = await stages.shareBuild(target, pm, cmd({ note: 'New build' }), 'client-a');
  const roundId = shared.receipt.refId!;
  const saved = await stages.saveRoundItems(target, client, roundId, { items: notes });
  const items = saved.rounds.find(round => round.id === roundId)!.items;
  await stages.submitRound(target, client, roundId, cmd());
  const classified = await stages.classifyRound(target, pm, roundId, cmd({ items: items.map((item, index) => ({ id: item.id, classification: labels[index] })) }), 'client-a');
  return classified.stage;
}

describe('project stages: development', () => {
  it('counts a round only when it holds a revision, and turns out-of-scope notes into change requests', async () => {
    await toDevelopmentStage();
    let summary = await feedbackRound(['The login button is broken'], ['fix']);
    expect(summary.revisionsUsed).toBe(0);
    summary = await feedbackRound(['Make the header blue', 'Add a loyalty program'], ['revision', 'out_of_scope']);
    expect(summary.revisionsUsed).toBe(1);
    expect(summary.rounds[0]).toMatchObject({ number: 2, status: 'classified', counts: true });
    expect(summary.requests).toEqual([expect.objectContaining({ status: 'open', title: 'Add a loyalty program', requestedBy: 'pm', roundId: summary.rounds[0]!.id })]);
    expect(summary.nextAction).toMatchObject({ who: 'pm', kind: 'answer_request' });
  });

  it('reminds the client that a round past the included ones costs additional, then sends it as usual', async () => {
    await toDevelopmentStage();
    for (let round = 0; round < 3; round += 1) await feedbackRound([`Change ${round}`], ['revision']);
    expect((await stages.summary(target, client)).revisionsUsed).toBe(3);

    const shared = await stages.shareBuild(target, pm, cmd({ note: 'Build 4' }), 'client-a');
    const roundId = shared.receipt.refId!;
    await stages.saveRoundItems(target, client, roundId, { items: ['One more change'] });
    await expect(stages.submitRound(target, client, roundId, cmd())).rejects.toMatchObject({ code: 'extra_round_unconfirmed' });
    const sent = await stages.submitRound(target, client, roundId, cmd({ acknowledgeExtra: true }));
    expect(sent.stage.rounds[0]).toMatchObject({ number: 4, status: 'submitted', extra: true });
    const events = (await conversation.timeline(target, pm)).items.filter(item => item.stage?.action === 'round_submitted');
    expect(events.at(-1)?.stage).toMatchObject({ number: 4, extra: true });
    expect(sent.stage.requests).toEqual([]);
    expect(sent.stage.nextAction).toMatchObject({ who: 'pm', kind: 'classify_round' });
    const items = sent.stage.rounds[0]!.items;
    const classified = await stages.classifyRound(target, pm, roundId, cmd({ items: items.map(item => ({ id: item.id, classification: 'revision' })) }), 'client-a');
    expect(classified.stage.revisionsUsed).toBe(4);
  });

  it('does not ask for confirmation while included rounds remain', async () => {
    await toDevelopmentStage();
    const shared = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    await stages.saveRoundItems(target, client, shared.receipt.refId!, { items: ['A change'] });
    const sent = await stages.submitRound(target, client, shared.receipt.refId, cmd({ acknowledgeExtra: true }));
    expect(sent.stage.rounds[0]).toMatchObject({ status: 'submitted', extra: false });
  });

  it('keeps one round open at a time and refuses empty or repeated sends', async () => {
    await toDevelopmentStage();
    const shared = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    expect(shared.stage.nextAction).toMatchObject({ who: 'client', kind: 'submit_round' });
    await expect(stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
    await expect(stages.submitRound(target, client, shared.receipt.refId, cmd())).rejects.toMatchObject({ code: 'round_empty' });
    await stages.saveRoundItems(target, client, shared.receipt.refId!, { items: ['A'] });
    await stages.submitRound(target, client, shared.receipt.refId, cmd());
    await expect(stages.saveRoundItems(target, client, shared.receipt.refId!, { items: ['B'] })).rejects.toMatchObject({ code: 'stage_mismatch' });
    await expect(stages.classifyRound(target, pm, shared.receipt.refId, cmd({ items: [] }), 'client-a')).rejects.toMatchObject({ status: 400 });
  });

  it('closes the contract when the client accepts the final delivery', async () => {
    await toDevelopmentStage();
    await expect(stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true }))).rejects.toMatchObject({ code: 'stage_mismatch' });
    const delivered = await stages.markFinalDelivery(target, pm, cmd({ note: 'All deliverables are live.' }), 'client-a');
    expect(delivered.stage).toMatchObject({ final: { note: 'All deliverables are live.', acceptedAt: null, build: { deploymentId: 'dpl_1' } },
      nextAction: { who: 'client', kind: 'accept_final' } });
    // The client accepts exactly the delivered build.
    await expect(stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true }))).rejects.toMatchObject({ code: 'final_changed' });
    await expect(stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true, buildHash: 'f'.repeat(64) })))
      .rejects.toMatchObject({ code: 'final_changed' });
    const accepted = await stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true, buildHash: await finalHash() }));
    expect(accepted.stage).toMatchObject({ stage: 'completed', final: { acceptedName: 'Juan Dela Cruz' }, nextAction: null });
    await expect(stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
  });

  it('opens each round on the current verified build, pinned to its deployment', async () => {
    await toDevelopmentStage();
    const first = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    expect(first.stage.rounds[0]).toMatchObject({ previewUrl: uat.url, build: { deploymentId: 'dpl_1', url: uat.url } });
    await stages.closeRound(target, pm, first.receipt.refId, cmd(), 'client-a');
    // A newer UAT build that is not shared yet is refused, so the client never gets a round they cannot see.
    uat = { url: 'https://project-a-dpl2.vercel.app', deploymentId: 'dpl_2', commitSha: 'b'.repeat(40) };
    await expect(stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a')).rejects.toMatchObject({ code: 'uat_build_changed' });
    await sharePreview();
    const second = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    expect(second.stage.rounds[0]).toMatchObject({ number: 2, build: { deploymentId: 'dpl_2' } });
    // The first round still points at the build it showed.
    expect(second.stage.rounds[1]).toMatchObject({ number: 1, status: 'closed', build: { deploymentId: 'dpl_1' } });
  });

  it('lets the PM close a round the client never sent; it never counts', async () => {
    await toDevelopmentStage();
    const shared = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    await stages.saveRoundItems(target, client, shared.receipt.refId!, { items: ['A draft'] });
    await expect(stages.closeRound(target, client, shared.receipt.refId, cmd())).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
    const closed = await stages.closeRound(target, pm, shared.receipt.refId, cmd(), 'client-a');
    expect(closed.stage.rounds[0]).toMatchObject({ status: 'closed', counts: null, extra: false });
    expect(closed.stage).toMatchObject({ revisionsUsed: 0, nextAction: { who: 'pm', kind: 'share_build' } });
    await expect(stages.submitRound(target, client, shared.receipt.refId, cmd())).rejects.toMatchObject({ code: 'stage_mismatch' });
    // The final delivery is no longer blocked.
    await stages.markFinalDelivery(target, pm, cmd({ note: '' }), 'client-a');
    // A sent round cannot be closed.
    const next = await stages.shareBuild(target, pm, cmd({ note: '' }), 'client-a');
    await stages.saveRoundItems(target, client, next.receipt.refId!, { items: ['A change'] });
    await stages.submitRound(target, client, next.receipt.refId, cmd());
    await expect(stages.closeRound(target, pm, next.receipt.refId, cmd(), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
  });

  it('takes back an unaccepted final delivery when the PM shares another build', async () => {
    await toDevelopmentStage();
    await stages.markFinalDelivery(target, pm, cmd({ note: 'Done?' }), 'client-a');
    const shared = await stages.shareBuild(target, pm, cmd({ note: 'One more fix' }), 'client-a');
    expect(shared.stage.final).toBeNull();
  });
});

describe('project stages: change requests', () => {
  it('lets the client ask for new work after closure, and the PM answer it without a price', async () => {
    await toDevelopmentStage();
    await stages.markFinalDelivery(target, pm, cmd({ note: '' }), 'client-a');
    await stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true, buildHash: await finalHash() }));
    const asked = await stages.requestChange(target, client, cmd({ title: 'Add a gift card page', description: 'For the holidays.' }));
    expect(asked.stage).toMatchObject({ stage: 'completed', nextAction: { who: 'pm', kind: 'answer_request' },
      requests: [expect.objectContaining({ status: 'open', title: 'Add a gift card page', requestedBy: 'client', reply: '', answeredAt: null })] });
    await expect(stages.answerRequest(target, client, asked.receipt.refId, cmd({ decision: 'will_do' }), 'client-a'))
      .rejects.toMatchObject({ status: 403 });
    const answered = await stages.answerRequest(target, pm, asked.receipt.refId, cmd({ decision: 'will_do', reply: 'We can start next week.' }), 'client-a');
    expect(answered.stage).toMatchObject({ stage: 'completed', nextAction: null,
      requests: [expect.objectContaining({ status: 'will_do', reply: 'We can start next week.' })] });
    await expect(stages.answerRequest(target, pm, asked.receipt.refId, cmd({ decision: 'wont_do' }), 'client-a'))
      .rejects.toMatchObject({ code: 'stage_mismatch' });
    const timeline = (await conversation.timeline(target, client)).items.filter(item => item.kind === 'stage_event');
    expect(timeline.find(item => item.stage?.action === 'request_made')?.body).toBe('Add a gift card page\n\nFor the holidays.');
    expect(timeline.find(item => item.stage?.action === 'request_answered')).toMatchObject({ body: 'We can start next week.',
      stage: { decision: 'will_do', title: 'Add a gift card page', extra: false } });
  });

  it('records a "won’t do" with no reply', async () => {
    await toDevelopmentStage();
    const asked = await stages.requestChange(target, client, cmd({ title: 'A mobile app too' }));
    const answered = await stages.answerRequest(target, pm, asked.receipt.refId, cmd({ decision: 'wont_do' }), 'client-a');
    expect(answered.stage.requests[0]).toMatchObject({ status: 'wont_do', reply: '' });
    expect(answered.stage.nextAction).toMatchObject({ who: 'pm', kind: 'share_build' });
  });

  it('lets the PM mark a "will do" request done, and only that', async () => {
    await toDevelopmentStage();
    const asked = await stages.requestChange(target, client, cmd({ title: 'Export to PDF' }));
    await expect(stages.completeRequest(target, pm, asked.receipt.refId, cmd(), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
    await stages.answerRequest(target, pm, asked.receipt.refId, cmd({ decision: 'will_do' }), 'client-a');
    await expect(stages.completeRequest(target, client, asked.receipt.refId, cmd())).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
    const done = await stages.completeRequest(target, pm, asked.receipt.refId, cmd(), 'client-a');
    expect(done.stage.requests[0]).toMatchObject({ status: 'done', doneAt: expect.any(String) });
    const events = (await conversation.timeline(target, client)).items.filter(item => item.stage?.action === 'request_completed');
    expect(events[0]?.stage).toMatchObject({ title: 'Export to PDF' });
  });

  it('refuses change requests before development', async () => {
    await expect(stages.requestChange(target, client, cmd({ title: 'Too early' }))).rejects.toMatchObject({ code: 'stage_mismatch' });
  });
});

describe('project stages: service levels in the contract', () => {
  const sla = {
    availabilityTarget: 99.5,
    supportHours: { days: [5, 1, 2, 3, 4], start: '09:00', end: '18:00', timezone: 'Asia/Manila' },
    maintenanceWindow: { day: 7, start: '02:00', durationMinutes: 120 },
    ticketTargets: {
      urgent: { responseMinutes: 30, resolutionMinutes: 240 }, high: { responseMinutes: 120, resolutionMinutes: 1440 },
      medium: { responseMinutes: 480, resolutionMinutes: 2880 }, low: { responseMinutes: 1440, resolutionMinutes: 7200 },
    },
    acceptanceWindowDays: 7,
    contractReference: 'DEV-2026-014',
  };

  it('offers the workspace standard as the starting point', async () => {
    await db.query(`insert into alpha_private.ops_ticket_sla_policies(workspace_id,priority,response_minutes,resolution_minutes,updated_by)
      values ('workspace-a','urgent',20,180,'admin')`);
    const defaults = await stages.slaDefaults(target, pm, 'client-a');
    expect(defaults).toMatchObject({ availabilityTarget: 99.9, acceptanceWindowDays: 7, ticketTargets: { urgent: { responseMinutes: 20, resolutionMinutes: 180 } } });
    await expect(stages.slaDefaults(target, client)).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
  });

  it('records the agreed service levels as version 1 when development starts, and shows them to both sides', async () => {
    await approvedPoc();
    const start = cmd({ sla });
    const started = await stages.startDevelopment(target, pm, start, 'client-a');
    expect(started.stage.sla).toMatchObject({ version: 1, availabilityTarget: 99.5, contractReference: 'DEV-2026-014',
      supportHours: { days: [1, 2, 3, 4, 5] }, maintenanceWindow: { day: 7 } });
    // Replaying the same operation records nothing new.
    expect((await stages.startDevelopment(target, pm, start, 'client-a')).receipt).toEqual(started.receipt);
    expect((await stages.summary(target, client)).sla).toMatchObject({ version: 1, ticketTargets: { urgent: { responseMinutes: 30 } } });
  });

  it('rejects service levels that do not make sense', async () => {
    await approvedPoc();
    const bad = [
      { ...sla, availabilityTarget: 80 },
      { ...sla, supportHours: { ...sla.supportHours, start: '18:00', end: '09:00' } },
      { ...sla, supportHours: { ...sla.supportHours, timezone: 'Mars/Olympus' } },
      { ...sla, ticketTargets: { ...sla.ticketTargets, high: { responseMinutes: 600, resolutionMinutes: 60 } } },
    ];
    for (const value of bad) {
      await expect(stages.startDevelopment(target, pm, cmd({ sla: value }), 'client-a')).rejects.toMatchObject({ code: 'invalid_stage_input' });
    }
  });

  it('adds a version for each amendment, and gives older projects their first one', async () => {
    await toDevelopmentStage();
    expect((await stages.summary(target, client)).sla).toBeNull();
    const first = await stages.amendSla(target, pm, cmd({ sla }), 'client-a');
    expect(first.stage.sla).toMatchObject({ version: 1 });
    const second = await stages.amendSla(target, pm, cmd({ sla: { ...sla, availabilityTarget: 99.9 } }), 'client-a');
    expect(second.stage.sla).toMatchObject({ version: 2, availabilityTarget: 99.9 });
    const { rows } = await db.query<{ n: number }>(`select count(*)::int as n from alpha_private.client_project_slas`);
    expect(rows[0]!.n).toBe(2);
    await expect(stages.amendSla(target, client, cmd({ sla }))).rejects.toMatchObject({ code: 'stage_action_not_allowed' });
  });

  it('refuses an amendment before development', async () => {
    await expect(stages.amendSla(target, pm, cmd({ sla }), 'client-a')).rejects.toMatchObject({ code: 'stage_mismatch' });
  });

  it('keeps the client’s optional rating with the accepted delivery', async () => {
    await toDevelopmentStage();
    await stages.markFinalDelivery(target, pm, cmd({ note: 'Done' }), 'client-a');
    await expect(stages.acceptFinal(target, client, cmd({ fullName: 'Juan Dela Cruz', consent: true, buildHash: await finalHash(), rating: 6 })))
      .rejects.toMatchObject({ code: 'invalid_stage_input' });
    const accepted = await stages.acceptFinal(target, client,
      cmd({ fullName: 'Juan Dela Cruz', consent: true, buildHash: await finalHash(), rating: 4, ratingComment: 'Quick and clear' }));
    expect(accepted.stage.final).toMatchObject({ rating: 4, ratingComment: 'Quick and clear' });
  });
});
