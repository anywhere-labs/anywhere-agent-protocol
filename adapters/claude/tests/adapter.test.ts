import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import type { CallOptions, ContentPart, Interaction, Snapshot } from '@anywhere-labs/aap';

import { ClaudeAgentAdapter, type ClaudeAdapterOptions } from '../src/adapter.js';
import { FakeSdk, assistantMsg, userMsg } from './fake-sdk.js';

const ctx: CallOptions = { signal: new AbortController().signal };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const text = (value: string): ContentPart[] => [{ type: 'text', text: value }];

async function waitFor<T>(read: () => T | Promise<T>, ok: (v: T) => boolean, label = 'condition', timeoutMs = 2000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (ok(value)) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface Harness {
  adapter: ClaudeAgentAdapter;
  fake: FakeSdk;
  cwd: string;
}

async function setup(options: Partial<ClaudeAdapterOptions> = {}): Promise<Harness> {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-adapter-')));
  const fake = new FakeSdk();
  const adapter = await ClaudeAgentAdapter.connect({ defaultCwd: root, sdk: fake.sdk, ...options });
  cleanups.push(async () => {
    await adapter.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { adapter, fake, cwd: root };
}

/** Adds a stored session after connect and makes the adapter notice it (an unknown id forces a rescan). */
async function addDisk(h: Harness, session: Parameters<FakeSdk['addSession']>[0]): Promise<void> {
  h.fake.addSession(session);
  await h.adapter.getSession({ session_id: session.id }, ctx);
}

const snapshot = (h: Harness, id: string): Promise<Snapshot> => h.adapter.getSnapshot({ session_id: id }, ctx);

async function idle(h: Harness, id: string): Promise<Snapshot> {
  return waitFor(() => snapshot(h, id), (s) => s.session.status === 'idle' && s.turns.length > 0 && s.turns.every((t) => t.status !== 'running'), 'idle session');
}

describe('ClaudeAgentAdapter — catalog', () => {
  it('publishes the agent and offers model, effort and mode before a session exists', async () => {
    const { adapter, cwd } = await setup();
    const { agents } = await adapter.getAgents({}, ctx);
    assert.equal(agents[0]!.id, 'claude');
    assert.equal(agents[0]!.status, 'ready');
    assert.equal(agents[0]!.version, '9.9.9');

    const insp = await adapter.inspectContext({ cwd }, ctx);
    const ids = insp.selections.map((s) => s.id);
    assert.deepEqual(ids, ['model', 'effort', 'mode']);
    assert.equal(insp.commands[0]!.name, 'review');
    // "default" follows the CLI's configured default and is never offered; the first concrete model is picked.
    const model = insp.selections.find((s) => s.id === 'model')!;
    assert.deepEqual((model.options ?? []).map((o) => o.value), ['smart', 'fast']);
    assert.equal(model.value, 'smart');

    const fast = await adapter.inspectContext({ cwd, draft_selections: { model: 'fast' } }, ctx);
    assert.deepEqual(fast.selections.map((s) => s.id), ['model', 'mode']);
    assert.equal(fast.selections.find((s) => s.id === 'model')!.value, 'fast');
  });
});

describe('ClaudeAgentAdapter — sessions', () => {
  it('creates a session and runs the first prompt with the chosen model and mode', async () => {
    const h = await setup();
    const { session, send_result } = await h.adapter.createSession(
      {
        cwd: h.cwd,
        selections: { model: 'fast', mode: 'acceptEdits' },
        initial_send: { client_msg_id: 'c1', parts: text('hello') },
      },
      ctx,
    );
    assert.equal(send_result?.outcome, 'started');
    const snap = await idle(h, session.id);
    assert.equal(snap.turns.length, 1);
    assert.deepEqual(snap.turns[0]!.items.map((i) => i.type), ['user', 'message']);

    const opts = h.fake.queries.find((q) => q.options.sessionId === session.id)!.options;
    assert.equal(opts.model, 'fast');
    assert.equal(opts.permissionMode, 'acceptEdits');
    assert.equal(opts.enableFileCheckpointing, true);
    assert.equal(snap.session.usage?.cost_usd, 0.001);
  });

  it('lists sessions found on disk and filters by a symlinked cwd', async () => {
    const h = await setup();
    await addDisk(h, { id: 's-disk', cwd: h.cwd, title: 'From disk', messages: [userMsg('u1', 'hi'), assistantMsg('a1', 'yo')] });
    const all = await h.adapter.getSessions({}, ctx);
    assert.ok(all.sessions.some((s) => s.id === 's-disk'));
    const link = path.join(os.tmpdir(), `claude-link-${process.pid}`);
    const { symlinkSync, unlinkSync } = await import('node:fs');
    symlinkSync(h.cwd, link);
    cleanups.push(() => unlinkSync(link));
    const filtered = await h.adapter.getSessions({ cwd: link }, ctx);
    assert.ok(filtered.sessions.some((s) => s.id === 's-disk'));
  });

  it('rebuilds the timeline of a stored session', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'first'), assistantMsg('a1', 'one'), userMsg('u2', 'second'), assistantMsg('a2', 'two')] });
    const snap = await snapshot(h, 's1');
    assert.equal(snap.turns.length, 2);
    assert.equal(snap.turns[1]!.id, 'u2');
  });

  it('renames and deletes through the SDK', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'x'), assistantMsg('a1', 'y')] });
    const renamed = await h.adapter.renameSession({ session_id: 's1', title: 'New name' }, ctx);
    assert.equal(renamed.session.title, 'New name');
    assert.deepEqual(h.fake.renamed, [{ id: 's1', title: 'New name' }]);
    await h.adapter.deleteSession({ session_id: 's1' }, ctx);
    assert.deepEqual(h.fake.deleted, ['s1']);
  });
});

describe('ClaudeAgentAdapter — compaction', () => {
  async function folded(): Promise<{ h: Harness; configRoot: string }> {
    const configRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-config-')));
    cleanups.push(() => rmSync(configRoot, { recursive: true, force: true }));
    const h = await setup({ claudeConfigDir: configRoot });
    const projectDir = path.join(configRoot, 'projects', '-project');
    mkdirSync(projectDir, { recursive: true });
    const createdAt = Date.now() - 60_000;
    h.fake.addSession({
      id: 's-host',
      cwd: h.cwd,
      title: 'Folded',
      createdAt,
      modified: createdAt + 1_000,
      firstPrompt: 'first',
      messages: [userMsg('u1', 'first'), assistantMsg('a1', 'one')],
    });
    h.fake.addSession({
      id: 's-cont',
      cwd: h.cwd,
      title: 'Folded',
      createdAt: createdAt + 30_000,
      modified: createdAt + 30_000,
      messages: [userMsg('u2', 'This session is being continued from a previous conversation'), assistantMsg('a2', 'two')],
    });
    writeFileSync(
      path.join(projectDir, 's-cont.jsonl'),
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.' } })}\n`,
    );
    // An unknown id forces a rescan, which folds the continuation into the conversation it continues.
    await h.adapter.getSession({ session_id: 's-host' }, ctx);
    return { h, configRoot };
  }

  it('lists a compacted conversation once, under the original id, and resumes the newest transcript', async () => {
    const { h } = await folded();
    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    const foldedSessions = all.sessions.filter((s) => s.title === 'Folded');
    assert.equal(foldedSessions.length, 1);
    assert.equal(foldedSessions[0]!.id, 's-host');
    assert.equal(foldedSessions[0]!.native_session_id, 's-cont');

    // The continuation's transcript is the conversation, and the pre-compaction id still resolves to it.
    const snap = await h.adapter.getSnapshot({ session_id: 's-host' }, ctx);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]!.id, 'u2');
    const viaOld = await h.adapter.getSession({ session_id: 's-cont' }, ctx);
    assert.equal(viaOld.session.id, 's-host');

    await h.adapter.send({ session_id: 's-host', client_msg_id: 'c9', parts: text('next') }, ctx);
    assert.equal(h.fake.last().options.resume, 's-cont');
  });

  it('renames and deletes every transcript of the folded conversation', async () => {
    const { h } = await folded();
    await h.adapter.renameSession({ session_id: 's-host', title: 'Renamed' }, ctx);
    assert.deepEqual(h.fake.renamed.map((r) => r.id).sort(), ['s-cont', 's-host']);
    await h.adapter.deleteSession({ session_id: 's-host' }, ctx);
    assert.deepEqual(h.fake.deleted.sort(), ['s-cont', 's-host']);
  });

  it('does not merge same-titled sessions that are not compaction continuations', async () => {
    const h = await setup();
    await addDisk(h, { id: 's-a', cwd: h.cwd, title: 'Same', messages: [userMsg('u1', 'a')] });
    await addDisk(h, { id: 's-b', cwd: h.cwd, title: 'Same', messages: [userMsg('u2', 'b')] });
    const all = await h.adapter.getSessions({ cwd: h.cwd }, ctx);
    assert.equal(all.sessions.filter((s) => s.title === 'Same').length, 2);
  });
});

describe('ClaudeAgentAdapter — interactions', () => {
  type CanUse = (name: string, input: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ behavior: string; [k: string]: unknown }>;

  /** A handler that asks permission for one tool, then reports what the adapter decided. */
  function askOnce(h: Harness, tool: string, input: Record<string, unknown>, out: { result?: { behavior: string; [k: string]: unknown } }, extra: Record<string, unknown> = {}) {
    h.fake.handler = async (q, user) => {
      const canUse = q.options.canUseTool as CanUse;
      out.result = await canUse(tool, input, { toolUseID: 'tu_1', signal: new AbortController().signal, ...extra });
      q.reply(user, 'done');
    };
  }

  async function firstInteraction(h: Harness, id: string): Promise<Interaction> {
    const snap = await waitFor(() => snapshot(h, id), (s) => (s.interactions ?? []).length > 0, 'interaction');
    return snap.interactions![0]!;
  }

  it('turns a permission request into an interaction and allows it', async () => {
    const h = await setup();
    const out: { result?: { behavior: string } } = {};
    askOnce(h, 'Write', { file_path: '/x/hello.txt', content: 'hi' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('write it') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'permission');
    assert.ok(i.actions.some((a) => a.id === 'allow'));
    assert.ok(i.actions.some((a) => a.id === 'deny'));
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'allow' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
  });

  it('denies with the reason the person typed', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; message?: string } } = {};
    askOnce(h, 'Bash', { command: 'rm -rf x' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('go') } }, ctx);
    const i = await firstInteraction(h, session.id);
    const feedback = i.actions.find((a) => a.id === 'deny_feedback');
    assert.ok(feedback, 'deny with feedback is offered');
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'deny_feedback', input: 'too risky' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'deny');
    assert.match(String(out.result?.message), /too risky/);
  });

  it('hands the answers of an AskUserQuestion form back to Claude', async () => {
    const h = await setup();
    const out: { result?: { behavior: string; updatedInput?: { answers?: Record<string, string> } } } = {};
    askOnce(h, 'AskUserQuestion', { questions: [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] }] }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('ask me') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'question');
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'submit', input: { q0: 'Blue' } as never }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'allow');
    assert.deepEqual(out.result?.updatedInput?.answers, { 'Which color?': 'Blue' });
  });

  it('presents a plan for approval and keeps planning when asked to revise', async () => {
    const h = await setup({});
    const out: { result?: { behavior: string; message?: string } } = {};
    askOnce(h, 'ExitPlanMode', { plan: '# Plan\n1. do it' }, out);
    const { session } = await h.adapter.createSession({ cwd: h.cwd, selections: { mode: 'plan' }, initial_send: { client_msg_id: 'c1', parts: text('plan') } }, ctx);
    const i = await firstInteraction(h, session.id);
    assert.equal(i.role, 'plan_approval');
    assert.match(i.summary ?? '', /do it/);
    await h.adapter.interact({ session_id: session.id, interaction_id: i.id, action_id: 'revise', input: 'smaller please' }, ctx);
    await idle(h, session.id);
    assert.equal(out.result?.behavior, 'deny');
    assert.match(String(out.result?.message), /smaller please/);
  });
});

describe('ClaudeAgentAdapter — turns', () => {
  it('interrupts a running turn and marks it interrupted', async () => {
    const h = await setup();
    h.fake.handler = async (q, user) => {
      let i = 0;
      while (!q.interrupted && i++ < 100) await new Promise((r) => setTimeout(r, 50));
      if (q.interrupted) {
        q.emit({ type: 'result', subtype: 'error_during_execution', uuid: 'r1', user_message_uuid: user.uuid, errors: ['interrupted'] });
      } else {
        q.reply(user, 'done');
      }
    };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('slow') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.interrupt({ session_id: session.id }, ctx);
    const snap = await waitFor(() => snapshot(h, session.id), (s) => s.turns[0]?.status === 'interrupted', 'interrupted');
    assert.equal(snap.turns[0]!.status, 'interrupted');
    // queries[0] is the catalog probe made on connect; the session's own process comes after it.
    assert.ok(h.fake.queries.some((q) => q.calls.includes('interrupt')));
  });

  it('queues and drains messages after the running turn finishes', async () => {
    const h = await setup();
    let barrier: () => void;
    const gate = new Promise<void>((r) => { barrier = r; });
    h.fake.handler = async (q, user) => { await gate; q.reply(user, 'done'); };
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('a') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    const queued = await h.adapter.send({ session_id: session.id, client_msg_id: 'c2', parts: text('b'), delivery: 'queue' }, ctx);
    assert.equal(queued.outcome, 'queued');
    barrier!();
    const snap = await waitFor(() => snapshot(h, session.id), (s) => s.turns.length === 2, 'both turns done', 5000);
    assert.equal(snap.turns.length, 2);
  });

  it('switches model and mode via setSelections', async () => {
    const h = await setup();
    const { session } = await h.adapter.createSession({ cwd: h.cwd, selections: { model: 'default' }, initial_send: { client_msg_id: 'c1', parts: text('hi') } }, ctx);
    await new Promise((r) => setTimeout(r, 50));
    await h.adapter.setSelections({ session_id: session.id, values: { model: 'fast', mode: 'auto' } }, ctx);
    const q = h.fake.last();
    assert.ok(q.calls.some((c) => c === 'setModel:fast'));
    assert.ok(q.calls.some((c) => c === 'setPermissionMode:auto'));
  });
});

describe('ClaudeAgentAdapter — fork & rewind', () => {
  it('forks a session at a turn boundary', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'one'), assistantMsg('a1', 'ONE'), userMsg('u2', 'two'), assistantMsg('a2', 'TWO')] });
    const { session: fork } = await h.adapter.forkSession({ session_id: 's1', upto_turn_id: 'u1', title: 'At turn 1' }, ctx);
    assert.deepEqual(h.fake.forks, [{ id: 's1', upToMessageId: 'a1', title: 'At turn 1' }]);
    const snap = await snapshot(h, fork.id);
    assert.equal(snap.turns.length, 1);
    assert.equal(snap.turns[0]!.id, 'u1');
  });

  it('rewinds only the conversation of a stored session and resumes at the kept message', async () => {
    const h = await setup();
    await addDisk(h, { id: 's1', cwd: h.cwd, messages: [userMsg('u1', 'a'), assistantMsg('a1', 'A'), userMsg('u2', 'b'), assistantMsg('a2', 'B')] });
    const before = await snapshot(h, 's1');
    assert.equal(before.turns.length, 2);
    await h.adapter.rewindSession({ session_id: 's1', after_turn_id: 'u1', mode: 'conversation' }, ctx);
    const after = await snapshot(h, 's1');
    assert.equal(after.turns.length, 1);
    await h.adapter.send({ session_id: 's1', client_msg_id: 'c3', parts: text('retry') }, ctx);
    await idle(h, 's1');
    assert.ok(!h.fake.queries.some((q) => q.calls.some((c) => c.startsWith('rewindFiles:'))), 'conversation mode leaves files alone');
    assert.equal(h.fake.last().options.resumeSessionAt, 'a1');
  });

  it('restores files and the conversation together after turns it ran itself', async () => {
    const h = await setup();
    const { session } = await h.adapter.createSession({ cwd: h.cwd, initial_send: { client_msg_id: 'c1', parts: text('first') } }, ctx);
    const one = await idle(h, session.id);
    await h.adapter.send({ session_id: session.id, client_msg_id: 'c2', parts: text('second') }, ctx);
    const two = await waitFor(() => snapshot(h, session.id), (s) => s.turns.length === 2 && s.turns.every((t) => t.status !== 'running'), 'two turns');
    const firstTurn = one.turns[0]!.id;
    const secondTurn = two.turns[1]!.id;
    await h.adapter.rewindSession({ session_id: session.id, after_turn_id: firstTurn, mode: 'both' }, ctx);
    // Files go back to how they were when the dropped turn's prompt arrived.
    assert.ok(h.fake.queries.some((q) => q.calls.includes(`rewindFiles:${secondTurn}`)));
    const after = await snapshot(h, session.id);
    assert.equal(after.turns.length, 1);
    await h.adapter.send({ session_id: session.id, client_msg_id: 'c3', parts: text('retry') }, ctx);
    await idle(h, session.id);
    assert.ok(typeof h.fake.last().options.resumeSessionAt === 'string');
  });
});


void waitFor;
void ({} as Interaction);
