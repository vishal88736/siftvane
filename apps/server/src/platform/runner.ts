import type { BehaviorLearner } from './behavior.js';
import type { AutonomyMode } from '@siftvane/shared';
import type { McpCaller, Mode } from '../inbox/contracts.js';
import type { InboxEngine, MissionContext, MissionOutcome } from '../inbox/engine.js';
import { emailsIn, explicitlyOneShot, interactivePlan, planFromProgram, statedSchedule, type CompiledIntent, type WorkflowPlan } from './planner.js';
import { repairProgram, type GenericStep } from './generic.js';
import { llmPlan, PlannerFailure, type PlannerCall } from './llmPlanner.js';
import { ProgramExecutor } from './programExecutor.js';
import type { AgentRecord, AgentState, PlatformService, ScheduleMode, Service, SourceCli } from './service.js';
import { RecipeService } from './recipes.js';
import { namespace, WorkspaceOps } from './workspaceOps.js';
import { address } from '../inbox/reader.js';
import { sanitizeText } from '../workspace/sanitize.js';

const errorCode = (error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z][A-Z0-9_]{2,70}$/.test(message) ? message : 'AGENT_STEP_FAILED';
};

const retryableRunError = (code: string) =>
  ['GOOGLE_TOKEN_REFRESH_UNAVAILABLE', 'GOOGLE_API_UNAVAILABLE', 'GOOGLE_RATE_LIMIT', 'GMAIL_SCAN_LIMIT', 'CURSOR_MODEL_UNAVAILABLE'].includes(code) ||
  /^(?:GMAIL|GOOGLE_WORKSPACE|CALENDAR_(?:LIST|READ|WRITE))_(?:429|5\d{2})$/.test(code);

const scheduleInterval = (mode: ScheduleMode) => mode === 'continuous' ? 300 : mode === 'daily' ? 86_400 : mode === 'weekly' ? 604_800 : null;

export function modeFor(inboxId: string): Mode {
  return inboxId === 'sandbox' ? 'sandbox' : `live:${inboxId}`;
}

export function detectSourceCli(clientName: string | undefined, explicit?: string): SourceCli {
  if (explicit && ['codex-cli', 'claude-code', 'cursor', 'cline', 'web'].includes(explicit)) return explicit as SourceCli;
  const name = (clientName ?? '').toLowerCase();
  if (/codex/.test(name)) return 'codex-cli';
  if (/claude/.test(name)) return 'claude-code';
  if (/cursor/.test(name)) return 'cursor';
  if (/cline/.test(name)) return 'cline';
  return 'other_mcp';
}

/**
 * Executes persistent agents: compiles requests into plans, runs each plan phase as an engine mission, pauses
 * on Tier 2 approvals, resumes automatically when the operator decides, and journals every step.
 */
export class MissionRunner {
  private timer: NodeJS.Timeout | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private ticking = false;
  private readonly pickerPolls = new Map<string, number>();
  private closed = false;
  /** Saved recipes ("muscle memory"): learned from agent runs, replayed with no model call. */
  readonly recipes: RecipeService;

  constructor(private readonly engine: InboxEngine, private readonly platform: PlatformService,
    private readonly options: { webOrigin: string; tickMs?: number; behavior?: BehaviorLearner }) {
    this.recipes = new RecipeService(engine, platform, this);
    engine.on('state', (state: { halted?: boolean; approval?: string }) => {
      if (state?.halted === true) this.platform.haltAll('KILL_SWITCH_ENGAGED');
      if (state?.approval) this.wakeForAnswer(state.approval);
    });
  }

  /** An answered owner question is acted on right away rather than at the agent's next scheduled run. */
  private wakeForAnswer(approvalId: string) {
    const approval = this.engine.store.approval(approvalId);
    const agentId = approval?.proposed_action.after?.agent_id;
    if (approval?.status !== 'APPROVED' || !['owner_question', 'owner_tool_call'].includes(approval.proposed_action.playbook) || typeof agentId !== 'string') return;
    const now = new Date().toISOString();
    // A one-shot agent waits in input_required for its questions; one more run uses the answer before it completes.
    const agent = this.platform.agent(agentId);
    const resumable = agent?.status === 'input_required' && !agent.state.running_run_id && agent.state.phase !== 'awaiting_photo_selection';
    const woken = this.platform.updateAgentIfStatus(agentId, 'active', () => ({ next_run_at: now })) ?? (resumable
      ? this.platform.updateAgentIfStatus(agentId, 'input_required', (current) => ({ status: 'active', next_run_at: now, state: { ...current.state, phase: 'start' } }))
      : null);
    if (woken) setImmediate(() => void this.tick());
  }

  start() {
    this.timer = setInterval(() => void this.tick(), this.options.tickMs ?? 400);
    this.timer.unref();
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.queue.catch(() => undefined);
  }

  /** Serializes platform missions and waits for the engine's single-writer lease to be free. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const deadline = Date.now() + 30_000;
      while (this.engine.busy()) {
        if (Date.now() > deadline) throw new Error('RUN_ALREADY_ACTIVE');
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
      }
      return work();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  async tick() {
    if (this.ticking || this.closed) return;
    this.ticking = true;
    try {
      this.platform.recoverAgentRuns();
      if (this.engine.halted()) return;
      this.options.behavior?.refreshDue();
      for (const agent of this.platform.waitingAgents()) {
        if (agent.state.phase === 'awaiting_photo_selection') await this.checkPicker(agent);
        else this.checkApprovals(agent);
      }
      this.recipes.checkApprovals();
      if (this.engine.busy() || this.engine.startQueuedApproval()) return;
      const [due] = this.platform.dueAgents();
      if (due) await this.exclusive(() => this.runAgent(due.id));
      else await this.recipes.runDue();
    } catch {
      // A failed tick is retried on the next interval; failures are journaled per agent.
    } finally {
      this.ticking = false;
    }
  }

  /**
   * With a model configured, the model composes every agent's program itself; there are no fixed workflows on this path.
   * If the model is unreachable or cannot produce a usable plan, provisioning fails with a clear error instead of
   * quietly building a different, hard-coded agent. Without a model (offline mode) the keyword compiler is used.
   */
  async plan(instruction: string, _services: string[] | undefined, inboxId: string, calls: PlannerCall[] = []):
    Promise<{ compiled: CompiledIntent; fallback: string | null; repairs?: string[] }> {
    // The AI is the planner: there are no built-in workflows to fall back on.
    if (this.engine.agent.mode !== 'llm') throw new Error('AI_PROVIDER_REQUIRED');
    let planned: Awaited<ReturnType<typeof llmPlan>>;
    try {
      const behavior = this.platform.behaviorProfile(inboxId);
      const ownerBehavior = behavior.built_by === 'user'
        ? sanitizeText(this.engine.redact(modeFor(inboxId), behavior.markdown), 2500).value : undefined;
      // The owner's connected tools (MCP apps, webhooks): any agent may use them through app.call.
      const tools = (await this.platform.tools?.catalog(inboxId).catch(() => null))?.entries ?? [];
      planned = await llmPlan(this.engine.agent, instruction, inboxId === 'sandbox' ? 'sandbox' : 'live', undefined, (call) => calls.push(call),
        ownerBehavior, tools);
    } catch (error) {
      if (error instanceof PlannerFailure && /^PLANNER_ACTION_(?:DROPPED|UNSUPPORTED)$/.test(error.message)) throw error;
      throw new Error(errorCode(error) === 'PLANNER_CHECK_UNAVAILABLE' ? 'AI_PLAN_CHECK_UNAVAILABLE' :
        /^PLANNER_(?:OUTPUT|PROGRAM)_INVALID$/.test(errorCode(error)) ? 'AI_PLAN_UNUSABLE' : 'AI_MODEL_UNAVAILABLE');
    }
    const stated = statedSchedule(instruction);
    // Meeting threads and owner questions continue over later emails, so these agents keep running unless told otherwise.
    const tracksMeetings = planned.program.some((step) => step.op === 'calendar.schedule_meetings' || step.op === 'inbox.assist');
    const scheduleMode = explicitlyOneShot(instruction) ? 'one_shot' : planned.scheduleMode !== 'one_shot' ? planned.scheduleMode :
      stated !== 'one_shot' ? stated : tracksMeetings && !/\b(?:just once|only once|one[- ]time|one[- ]off)\b/i.test(instruction) ? 'continuous' : 'one_shot';
    return { compiled: planFromProgram({ program: planned.program, name: planned.name, scheduleMode, reasoning: planned.reasoning },
      instruction, 'llm-planner'), fallback: null, repairs: planned.issues };
  }

  async provision(input: {
    userId: string; inboxId: string; instruction: string; agentName?: string; services?: string[]; scheduleMode?: ScheduleMode;
    intervalSeconds?: number; autonomyMode?: AutonomyMode; autoSwitch: boolean; sourceCli: SourceCli; switchedBy: 'cli_auto' | 'web_ui';
    clientProgram?: GenericStep[];
    originTokenId?: string;
    authorize?: (compiled: CompiledIntent, services: Service[]) => void;
  }) {
    this.engine.guard();
    const calls: PlannerCall[] = [];
    const { compiled, fallback, repairs } = input.clientProgram
      ? { compiled: await this.compileClientProgram(input.inboxId, input.clientProgram, input.instruction, input.agentName, input.scheduleMode), fallback: null, repairs: [] }
      : await this.plan(input.instruction, input.services, input.inboxId, calls);
    this.engine.guard();
    const services = [...new Set([...compiled.services, ...(input.services ?? []).filter((value): value is Service =>
      ['gmail', 'calendar', 'drive', 'docs', 'sheets', 'photos'].includes(value))])];
    const scheduleMode = input.scheduleMode ?? compiled.scheduleMode;
    input.authorize?.(compiled, services);
    const agent = this.platform.createAgent({
      userId: input.userId, inboxId: input.inboxId, name: input.agentName?.trim() || compiled.name, goal: input.instruction,
      sourceCli: input.sourceCli, services, plan: compiled.plan, scheduleMode, autonomyMode: input.autonomyMode,
      intervalSeconds: scheduleMode === 'one_shot' ? null : input.intervalSeconds ?? scheduleInterval(scheduleMode),
      state: { originTokenId: input.originTokenId, ...(calls.length ? { planning_calls: calls } : {}) },
    });
    this.platform.log({ userId: input.userId, agentId: agent.id, runId: null, service: 'system', action: 'compile_plan',
      input: input.instruction, output: `${compiled.plan.planner}: ${compiled.plan.template} · ${compiled.plan.steps.length} steps · ${services.join(', ')}` +
        (fallback ? ` (LLM planner unavailable: ${fallback})` : '') + (compiled.plan.params.reasoning ? ` — ${compiled.plan.params.reasoning}` : ''),
      verdict: 'ALLOW_TIER_0', ruleId: fallback ? 'PLAN_FALLBACK_DETERMINISTIC' : 'PLAN_VALIDATED', verified: true });
    if (repairs?.length) {
      this.platform.log({ userId: input.userId, agentId: agent.id, runId: null, service: 'policy', action: 'plan_steps_rejected',
        input: `${repairs.length} model step(s) failed validation or grounding`, output: repairs.join(' | '),
        verdict: 'BLOCKED', ruleId: 'PLAN_STEP_REJECTED', verified: true });
    }
    const switched = input.autoSwitch ? this.platform.switchAgent(input.userId, agent.id, input.switchedBy,
      input.switchedBy === 'cli_auto' ? `Auto-switched after ${input.sourceCli} provisioned "${agent.name}"` : `Created "${agent.name}" from the web console`) : null;
    if (!input.clientProgram) this.options.behavior?.queueOnActivity(input.inboxId);
    setImmediate(() => void this.tick());
    return {
      agent_id: agent.id, name: agent.name, status: agent.status, switched: Boolean(switched),
      plan_summary: {
        template: compiled.plan.template, planner: compiled.plan.planner, services, schedule_mode: scheduleMode,
        reasoning: compiled.plan.params.reasoning ?? null,
        steps: compiled.plan.steps.map((step) => `${step.service}.${step.action}${step.tier_hint === 2 ? ' [Tier 2 approval]' : ''}: ${step.label}`),
        workflow: compiled.plan.steps,
      },
      dashboard_url: this.options.webOrigin.replace(/\/$/, '') + '/#agents',
    };
  }

  private async compileClientProgram(inboxId: string, program: GenericStep[], instruction: string, name?: string, scheduleMode?: ScheduleMode) {
    const recipients = new Set(emailsIn(instruction));
    if (program.some((step) => step.op === 'mail.send' && step.to.some((to) => !recipients.has(to.toLowerCase())))) {
      throw new PlannerFailure('PLANNER_ACTION_DROPPED', ['Include every outbound address in the user instruction.']);
    }
    const catalog = program.some((step) => step.op === 'app.call') ? await this.platform.tools?.catalog(inboxId) : undefined;
    const { steps, issues } = repairProgram(program, instruction, [], {}, catalog?.entries);
    if (issues.length || !steps.length) throw new PlannerFailure('PLANNER_PROGRAM_INVALID', issues);
    const modelSteps = steps.filter((step) => ['branch', 'classify', 'extract', 'mail.draft_replies', 'calendar.schedule_meetings', 'inbox.assist'].includes(step.op) ||
      (step.op === 'mail.search' && step.about) || (step.op === 'summarize' && step.instructions));
    // AI steps run on the server's own model; without one they cannot run, so the program is refused rather than degraded.
    if (modelSteps.length && this.engine.agent.mode !== 'llm') throw new PlannerFailure('MCP_MODEL_STEP_UNAVAILABLE', modelSteps.map((step) =>
      `${step.id} (${step.op}) needs an AI model on the Siftvane server, and none is configured. Configure one, or make those decisions with the direct MCP tools.`));
    return planFromProgram({ program: steps, name: name || 'MCP agent', scheduleMode: scheduleMode ?? statedSchedule(instruction),
      serverModel: modelSteps.length > 0 }, instruction, 'mcp-client');
  }

  interactiveAgent(userId: string, inboxId: string, sourceCli: SourceCli) {
    const existing = this.platform.agents(userId).find((agent) => agent.state.interactive && agent.inbox_id === inboxId && agent.source_cli === sourceCli);
    if (existing) return existing;
    return this.platform.createAgent({ userId, inboxId, name: `Interactive ${sourceCli} session`, goal: 'Direct Workspace tool calls from a connected CLI agent.',
      sourceCli, services: ['drive', 'docs', 'sheets', 'photos'], plan: interactivePlan(), scheduleMode: 'one_shot', intervalSeconds: null,
      state: { interactive: true, phase: 'interactive' }, startNow: false });
  }

  /** Runs one direct MCP Workspace operation as a traced, policy-gated mission attributed to the caller. */
  direct<T>(agent: AgentRecord, caller: McpCaller, work: (ops: WorkspaceOps, context: MissionContext) => Promise<T>) {
    return this.exclusive(async () => {
      let result: T | undefined;
      const mode = modeFor(agent.inbox_id);
      const handle = this.engine.mission('mcp.' + caller.tool, mode, async (context) => {
        const ops = new WorkspaceOps(context, this.engine.workspace(mode), this.platform,
          { userId: agent.user_id, agentId: agent.id, inboxId: agent.inbox_id }, this.engine.stagingRoot());
        result = await work(ops, context);
      }, caller);
      const run = await handle.done;
      if (run.status !== 'COMPLETED') throw new Error(run.error ?? 'INBOX_OPERATION_FAILED');
      this.platform.updateAgent(agent.id, { run_count: agent.run_count + 1, last_run_at: new Date().toISOString() });
      return { result: result as T, run_id: run.id };
    });
  }

  stopAgent(agent: AgentRecord, cancel: boolean) {
    const updated = this.platform.updateAgentIfStatus(agent.id, agent.status, () => ({
      status: cancel ? 'archived' : 'paused', next_run_at: null,
    }));
    if (!updated) throw new Error('AGENT_STATUS_CHANGED');
    if (updated.state.running_run_id) {
      this.engine.stopMission(updated.state.running_run_id, cancel ? 'AGENT_RUN_CANCELLED' : 'AGENT_RUN_PAUSED');
    }
    if (cancel) {
      const mode = modeFor(updated.inbox_id);
      const activeRunApprovals = updated.state.running_run_id ? this.engine.store.approvals(mode, updated.state.running_run_id)
        .map((approval) => approval.approval_id) : [];
      for (const id of new Set([...updated.state.pending_approvals, ...activeRunApprovals])) {
        const approval = this.engine.store.approval(id);
        if (approval?.status === 'PENDING') this.engine.store.updateApproval({ ...approval, status: 'REJECTED' });
      }
    }
    return updated;
  }

  resumeAgent(agent: AgentRecord) {
    this.engine.guard();
    if (!['paused', 'halted', 'completed'].includes(agent.status)) throw new Error('AGENT_ALREADY_ACTIVE');
    const updated = this.platform.updateAgentIfStatus(agent.id, agent.status, (current) => {
      if (current.state.running_run_id) throw new Error('AGENT_RUN_STOPPING');
      // A connected client's interactive session has no workflow to run: resuming it (after the kill switch) only lets the
      // client's direct tool calls through again, exactly as it was created.
      if (current.state.interactive) return { status: 'active', next_run_at: null, state: { ...current.state, phase: 'interactive', last_error: null } };
      const waiting = current.schedule_mode === 'one_shot' && current.state.pending_approvals.some((id) => this.engine.store.approval(id)?.status === 'PENDING');
      return { status: waiting ? 'input_required' : 'active', next_run_at: waiting ? null : new Date().toISOString(),
        state: current.status === 'completed' ? { ...current.state, phase: 'start' } : current.state };
    });
    if (!updated) throw new Error('AGENT_STATUS_CHANGED');
    setImmediate(() => void this.tick());
    return updated;
  }

  updateAgentSchedule(agent: AgentRecord, mode: ScheduleMode, intervalSeconds?: number, autonomyMode?: AutonomyMode) {
    this.engine.guard();
    if (agent.status === 'archived' || agent.state.interactive) throw new Error('AGENT_NOT_AVAILABLE');
    const interval = mode === 'one_shot' ? null : intervalSeconds ?? scheduleInterval(mode);
    const result = this.platform.updateAgentIfStatus(agent.id, agent.status, (current) => {
      if (current.state.running_run_id) throw new Error('AGENT_RUN_STOPPING');
      const waitingForPhotos = current.status === 'input_required' && current.state.phase === 'awaiting_photo_selection';
      const active = current.status === 'active' || current.status === 'input_required' && mode !== 'one_shot' && !waitingForPhotos;
      return { schedule_mode: mode, interval_seconds: interval, autonomy_mode: autonomyMode ?? current.autonomy_mode,
        status: active ? 'active' : current.status, next_run_at: active ? new Date(Date.now() + (interval ?? 0) * 1000).toISOString() : null };
    });
    if (!result) throw new Error('AGENT_STATUS_CHANGED');
    return result;
  }

  private checkApprovals(agent: AgentRecord) {
    const statuses = agent.state.pending_approvals.map((id) => {
      const approval = this.engine.store.approval(id);
      // An approval that lapsed without a decision counts as declined, so the agent never hangs in "Needs Approval".
      if (approval?.status === 'PENDING' && Date.parse(approval.expires_at) <= Date.now()) {
        this.engine.store.updateApproval({ ...approval, status: 'EXPIRED' });
        return 'EXPIRED';
      }
      return approval?.status ?? 'FAILED';
    });
    if (statuses.some((status) => status === 'PENDING' || status === 'EXECUTING')) return;
    const log = (action: string, output: string, verified: boolean) => this.platform.log({ userId: agent.user_id, agentId: agent.id, runId: null,
      service: agent.state.phase === 'awaiting_review' ? 'policy' : 'gmail', action, input: agent.state.pending_approvals.join(', '), output,
      verdict: 'GATE_TIER_2', ruleId: 'OPERATOR_DECISION', verified });
    log('review_resolved', `${statuses.filter((status) => status !== 'EXPIRED').length} flagged item(s) resolved by the operator` +
      (statuses.includes('EXPIRED') ? `, ${statuses.filter((status) => status === 'EXPIRED').length} expired` : '') + '.', true);
    this.platform.updateAgentIfStatus(agent.id, 'input_required', (current) => ({
      ...(current.state.last_error ? { status: 'paused', next_run_at: null } : this.afterRun(current)),
      state: { ...current.state, phase: 'start', pending_approvals: [] },
    }));
  }

  /** Resumes a photo agent once the user has picked receipts in Google Photos (polled at most every 5 s). */
  private async checkPicker(agent: AgentRecord) {
    if (Date.now() - (this.pickerPolls.get(agent.id) ?? 0) < 5000) return;
    this.pickerPolls.set(agent.id, Date.now());
    const adapter = this.engine.workspace(modeFor(agent.inbox_id));
    if (!await adapter.photoPickerReady?.().catch(() => false)) return;
    this.platform.log({ userId: agent.user_id, agentId: agent.id, runId: null, service: 'photos', action: 'photo_selection_received',
      input: 'Google Photos Picker', output: 'The operator selected photos; resuming the agent.', verdict: 'GATE_TIER_2', ruleId: 'OPERATOR_PHOTO_SELECTION', verified: true });
    this.platform.updateAgentIfStatus(agent.id, 'input_required', (current) => ({ status: 'active', next_run_at: new Date().toISOString(),
      state: { ...current.state, phase: 'start', picker_uri: null } }));
  }

  private afterRun(agent: AgentRecord): Pick<AgentRecord, 'status' | 'next_run_at'> {
    if (agent.schedule_mode === 'one_shot') return { status: 'completed', next_run_at: null };
    const seconds = agent.interval_seconds ?? scheduleInterval(agent.schedule_mode) ?? 300;
    return { status: 'active', next_run_at: new Date(Date.now() + seconds * 1000).toISOString() };
  }

  async runAgent(id: string) {
    const candidate = this.platform.agent(id);
    if (!candidate || candidate.status !== 'active' || !candidate.next_run_at || candidate.next_run_at > new Date().toISOString()) return null;
    const mode = modeFor(candidate.inbox_id);
    let claimed = false;
    let pending: string[] = [];
    let phase = candidate.state.phase;
    let notes: string[] = [];
    let observed: AgentState['observed'];
    let mailCursor: AgentState['mail_cursor'];
    const failures = new Set<string>();
    const track = async (action: Promise<MissionOutcome>) => {
      const outcome = await action;
      if (outcome.approvalId) pending.push(outcome.approvalId);
      if (!outcome.verified && outcome.decision !== 'APPROVAL_REQUIRED') {
        failures.add(outcome.decision === 'BLOCKED' ? outcome.ruleId : outcome.outcome || 'ACTION_UNVERIFIED');
      }
      return outcome;
    };
    const checkControl = () => {
      if (!claimed) return;
      const current = this.platform.agent(id);
      if (!current || current.status === 'archived') throw new Error('AGENT_RUN_CANCELLED');
      if (current.status !== 'active') throw new Error('AGENT_RUN_PAUSED');
    };
    const handle = this.engine.mission('agent:' + id, mode, async (context) => {
      // The engine holds the shared lease before the agent's due state is changed.
      const agent = this.platform.claimDueAgent(id, context.runId);
      if (!agent) return;
      claimed = true;
      phase = agent.state.phase;
      for (const call of agent.state.planning_calls ?? []) {
        context.recordModel({ event: 'AGENT_MODEL_CALL', phase: call.phase, status: call.status }, call.usage);
      }
      context.record('PLAN', { agent_id: agent.id, agent_name: agent.name, template: agent.workflow_plan.template, phase,
        planner: agent.workflow_plan.planner, steps: agent.workflow_plan.steps.map((step) => step.id) });
      const tracked: MissionContext = { ...context, execute: (action) => track(context.execute({ ...action, originTokenId: agent.state.originTokenId, originScopes: agent.workflow_plan.params.mcp_scopes })),
        queueBatch: (actions, reason) => track(context.queueBatch(actions, reason)) };
      const ops = new WorkspaceOps(tracked, this.engine.workspace(mode), this.platform,
        { userId: agent.user_id, agentId: agent.id, inboxId: agent.inbox_id }, this.engine.stagingRoot());
      const result = await this.execute(agent, tracked, ops);
      pending = [...new Set([...pending, ...result.pending])];
      phase = result.phase;
      notes = result.notes;
      observed = result.observed;
      mailCursor = result.mailCursor;
      for (const failure of result.failures) failures.add(failure);
      if (failures.size) {
        notes = [...notes, ...failures];
        context.record('CHECK', { outcome: 'REQUESTED_ACTION_UNVERIFIED', errors: [...failures] });
        throw new Error(failures.values().next().value);
      }
    }, undefined, checkControl);
    const run = await handle.done;
    if (!claimed) return null;
    const failure = run.error ?? failures.values().next().value ?? null;
    if (failure) {
      this.platform.log({ userId: candidate.user_id, agentId: id, runId: run.id, service: 'system',
        action: 'mission_failed', input: phase, output: failure,
        verdict: 'BLOCKED', ruleId: failure, verified: false });
    }
    const activeApprovals = [...new Set(pending)].filter((approvalId) => this.engine.store.approval(approvalId));
    this.platform.finishAgentRun(id, run.id, (agent) => {
      const state = { ...agent.state, phase, pending_approvals: activeApprovals, last_error: failure, notes: [...new Set([...notes, ...failures])],
        ...(observed ? { observed } : {}),
        ...(run.status === 'COMPLETED' && !failure && phase !== 'awaiting_photo_selection'
          ? { consecutive_interruptions: 0, ...(mailCursor ? { mail_cursor: { ...agent.state.mail_cursor, ...mailCursor } } : {}) } : {}),
        ...(phase !== agent.state.phase ? { phase_started_at: new Date().toISOString() } : {}) };
      if (run.status === 'HALTED' || this.engine.halted()) return { status: 'halted', next_run_at: null, state };
      // A watcher (continuous/daily/weekly) keeps watching while its review items wait: each new email gets its own
      // approval (drafts are deduplicated per message), and every still-open approval stays listed on the agent.
      if ((phase === 'start' || phase === 'awaiting_review') && agent.schedule_mode !== 'one_shot' && run.status === 'COMPLETED' && !failure) {
        const open = [...new Set([...agent.state.pending_approvals, ...activeApprovals])]
          .filter((approvalId) => this.engine.store.approval(approvalId)?.status === 'PENDING');
        return { ...this.afterRun(agent), state: { ...state, phase: 'start', pending_approvals: open } };
      }
      if (failure && agent.schedule_mode !== 'one_shot' && retryableRunError(failure)) {
        return { status: 'active', next_run_at: new Date(Date.now() + 60_000).toISOString(),
          state: { ...state, pending_approvals: [...new Set([...agent.state.pending_approvals, ...activeApprovals])] } };
      }
      if (activeApprovals.length) return { status: 'input_required', next_run_at: null,
        state: { ...state, phase: phase === 'start' ? 'awaiting_review' : phase } };
      if (run.status !== 'COMPLETED' || failure) return { status: 'paused', next_run_at: null, state };
      if (phase === 'awaiting_photo_selection') return { status: 'input_required', next_run_at: null,
        state: { ...state, picker_uri: notes.find((note) => note.startsWith('https://')) ?? null } };
            return { ...this.afterRun(agent), state };
    });
    return run;
  }

  regenerateReply(userId: string, inboxId: string, id: string) {
    const row = this.engine.store.approval(id);
    const mode = modeFor(inboxId);
    if (!row || row.mode !== mode || row.proposed_action.playbook !== 'agent_reply') throw new Error('APPROVAL_NOT_AVAILABLE');
    if (row.status !== 'PENDING' || this.engine.store.isApprovalQueued(id) || Date.parse(row.expires_at) <= Date.now()) {
      throw new Error('APPROVAL_NOT_PENDING');
    }
    const origin = this.engine.store.run(row.run_id);
    if (!origin?.trigger.startsWith('agent:')) throw new Error('REPLY_SOURCE_UNAVAILABLE');
    const agent = this.platform.ownedAgent(userId, origin.trigger.slice('agent:'.length));
    if (agent.inbox_id !== inboxId) throw new Error('APPROVAL_NOT_AVAILABLE');
    if (this.engine.agent.mode !== 'llm') throw new Error('AI_PROVIDER_REQUIRED');
    const action = row.proposed_action;
    if (!action.threadId) throw new Error('REPLY_SOURCE_UNAVAILABLE');
    return this.engine.mission('regenerate_reply:' + id, mode, async (context) => {
      await context.charge();
      const thread = await this.engine.readMessages(mode, { threadId: action.threadId, keywords: [], limit: 50 }, context.signal);
      const message = thread.find((item) => item.id === action.sourceId && address(item.from) === action.effectiveContact);
      if (!message) throw new Error('REPLY_SOURCE_UNAVAILABLE');
      const ops = new WorkspaceOps(context, this.engine.workspace(mode), this.platform, { userId, agentId: agent.id, inboxId }, this.engine.stagingRoot());
      const text = await new ProgramExecutor(this.engine, this.platform, agent, context, ops).regenerateReply(message);
      context.checkout();
      this.engine.replacePendingReply(row, text);
      context.record('CHECK', { action: 'regenerate_reply', approval_id: id, thread_id: action.threadId, outcome: 'VERIFIED' });
    });
  }

  private execute(agent: AgentRecord, context: MissionContext, ops: WorkspaceOps) {
    if (agent.workflow_plan.template !== 'generic') throw new Error('AGENT_PLAN_RETIRED');
    return new ProgramExecutor(this.engine, this.platform, agent, context, ops).run();
  }
}

export type { WorkflowPlan };
export { namespace };
