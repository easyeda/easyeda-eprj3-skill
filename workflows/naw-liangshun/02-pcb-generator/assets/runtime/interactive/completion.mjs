/** One completion decision for current cold evidence; no geometry writes or EDA calls. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha256, stableStringify } from './protocol.mjs';
import { requireState, taskDirs, unresolvedWrites, physicalHash, padHeatWeldingHash,readOperations } from './task.mjs';
import { confirmedSessionClose } from './cold-audit.mjs';
import { currentProjectFiles } from './project-manifest.mjs';
import { projectCircuit, verifyProjectNative } from './layout.mjs';
import { readBoundNative, finishClearanceOptions } from './finishing.mjs';
import { routingPermission } from './stages.mjs';
import { verifyFinalNetlists } from './final-netlist.mjs';
import {verifyReconstructedGroundCold} from './ground-baseline.mjs';
import {verifyGroundRepairReplay} from './ground-replay.mjs';
import {normalizeDrcReport} from './drc-report.mjs';
import { differentialPairs } from '../workflow/lib/project-plan.mjs';
import { verifyRequiredPcbFile, buildRequiredPcbPolicy, objectHash } from '../scripts/pcb-required-quality.mjs';

const need = (condition, message) => { if (!condition) throw Error(message); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const hashFile = file => sha256(fs.readFileSync(file));
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pass = check => check?.status === 'PASS';
const accepted = check => ['PASS', 'NOT_APPLICABLE'].includes(check?.status);
const hashKeys = ['artifactSha256', 'inputSha256', 'contractSha256', 'policySha256', 'verifierSha256'];
const dependencyNames = ['completion.mjs', 'journal.mjs', 'drc-report.mjs', 'cold-audit.mjs', 'final-netlist.mjs', 'project-manifest.mjs',
  'stages.mjs', 'finishing.mjs', 'layout.mjs', 'ground.mjs', 'ground-baseline.mjs', 'routing-quality.mjs', 'task.mjs', 'protocol.mjs', 'initialization.mjs', 'placement-only.mjs', 'diagnostic-thickness-routing.mjs', 'footprint-revision.mjs',
  '../workflow/lib/project-plan.mjs', '../workflow/lib/project-constraints.mjs', '../workflow/lib/board-thickness.mjs',
  '../workflow/lib/routing-style-policy.mjs',
  '../workflow/lib/layout-only.mjs', '../workflow/lib/placement-geometry.mjs', '../workflow/lib/native-mechanical-geometry.mjs',
  '../workflow/lib/edge-mount-allowances.mjs', '../workflow/schema/edge-mount-allowances.schema.json',
  '../scripts/pcb-required-quality.mjs', '../scripts/pcb-native-geometry.mjs', '../scripts/pcb-detail-quality.mjs',
  'fanout.mjs','../scripts/pcb-outward-fanout.mjs','../scripts/pcb-placement-escapes.mjs','../scripts/pcb-signal-escape.mjs','../scripts/pcb-power-escape.mjs','../scripts/pcb-pad-axis.mjs',
  '../scripts/pcb-junctions.mjs', '../scripts/pcb-teardrop-geometry.mjs', '../scripts/pcb-rules.mjs', '../scripts/p2-pcbmaze.mjs',
  '../scripts/pcb-polygon.mjs', '../scripts/pcb-simple-outline.mjs', '../scripts/pcb-copper-boundary.mjs', '../scripts/pcb-footprint-boundary.mjs', '../scripts/pcb-footprint-regions.mjs', '../scripts/pcb-connectivity.mjs', 'geometry.mjs',
  '../scripts/pcb-segment-geometry.mjs', '../scripts/pcb-orthogonal-inset.mjs', '../scripts/pcb-ground-access.mjs', '../scripts/pcb-plane.mjs','ground-bridges.mjs','ground-replay.mjs',
  'manufacturing-files.mjs', 'manufacturing-geometry.mjs', '../design-rules-json/clearance-rules.json',
  '../design-rules-json/pcb-routing-quality-rules.json', '../../../references/design-rules/project-policy.json'];
const fingerprint = () => objectHash(dependencyNames.map(name => [name, hashFile(new URL(name, import.meta.url))]));
const loadedFingerprint = fingerprint();

export function completionVerifierIdentity() {
  const current = fingerprint();
  return { schema: 'pcb-interactive-completion-verifier/v1', sha256: current, stable: current === loadedFingerprint };
}

function confirmedColdLifecycle(final) {
  if (!Array.isArray(final?.steps)) return false;
  const writers = final.steps.filter(step => step.step === 'close-writer');
  const opens = final.steps.filter(step => step.step === 'cold-open');
  if (writers.length !== 1 || opens.length !== 1) return false;
  const writer = writers[0], opened = opens[0], writerId = writer.detail?.sessionId, coldId = final.coldSessionClose?.sessionId;
  return typeof writerId === 'string' && writerId.length > 0 && typeof coldId === 'string' && coldId.length > 0
    && writer.ok === true && confirmedSessionClose(writer.detail, writerId) && opened.ok === true
    && opened.sessionId === coldId && opened.sessionId !== writerId
    && final.steps.indexOf(writer) < final.steps.indexOf(opened);
}

function applicableChecks(final, constraints) {
  const pcb = constraints.pcb || constraints, project = final?.checks?.PROJECT_CONSTRAINTS?.project;
  const checks = Array.isArray(project?.checks) ? project.checks : [];
  const summarize = (rules, reason) => {
    const selected = rules.map(rule => checks.find(check => check.rule === rule));
    const ok = selected.length > 0 && selected.every(pass);
    return { status: ok ? 'PASS' : 'NOT_VERIFIED', reason: ok ? undefined : reason,
      checks: selected.filter(Boolean), missing: rules.filter((_, i) => !selected[i]) };
  };
  let pairs;
  try { pairs = differentialPairs(pcb); }
  catch (error) { return { DIFFERENTIAL_PAIR: { status: 'NOT_VERIFIED', reason: error.message },
    EQUAL_LENGTH: { status: 'NOT_VERIFIED', reason: 'Project declarations are invalid' } }; }
  const measuredDiff = pairs.length ? summarize(['DIFF_CORNERS', ...pairs.flatMap(pair => [
    'DIFF_WIDTH:' + pair.name, 'DIFF_VIA_COUNT:' + pair.name, 'DIFF_SKEW:' + pair.name,
    'DIFF_IMPEDANCE_GAP:' + pair.name,
  ])], 'Declared differential requirements lack current passing copper checks')
    : { status: 'NOT_APPLICABLE', reason: 'No differential pairs are declared' };
  const missingDiff = pairs.flatMap(pair => ['widthMil', 'gapMil', 'impedanceOhm', 'maxSkewMil']
    .filter(key => !Number.isFinite(pair[key]) || (key === 'maxSkewMil' ? pair[key] < 0 : pair[key] <= 0))
    .map(key => pair.name + '.' + key));
  if (pairs.length && (!pcb.stackup || typeof pcb.stackup !== 'object' || Array.isArray(pcb.stackup))) missingDiff.push('pcb.stackup');
  const diff = pairs.length ? { ...measuredDiff, status: 'NOT_VERIFIED', missing: [...missingDiff, ...(measuredDiff.missing || [])],
    reason: missingDiff.length ? 'Declared differential requirements lack explicit interface parameters or project stackup basis'
      : 'Measured width, length and corner checks do not verify coupled gap or stackup impedance; no calibrated verifier is implemented',
    unsupported: ['COUPLED_GAP_VERIFICATION', 'CALIBRATED_STACKUP_IMPEDANCE'] } : measuredDiff;
  const rawGroups = pcb.equalLengthGroups || [];
  const groups = Array.isArray(rawGroups) && rawGroups.length
    ? rawGroups[0]?.paths ? rawGroups : [{ name: 'EQUAL_LENGTH' }] : [];
  const equal = !Array.isArray(rawGroups) ? { status: 'NOT_VERIFIED', reason: 'Equal-length declaration is invalid' }
    : groups.length ? summarize(groups.map(group => 'EQUAL_LENGTH:' + group.name), 'Declared equal-length paths lack current measurements')
      : { status: 'NOT_APPLICABLE', reason: 'No equal-length groups are declared' };
  return { DIFFERENTIAL_PAIR: diff, EQUAL_LENGTH: equal,
    IMPEDANCE: pairs.length
      ? { status: 'NOT_VERIFIED', reason: 'No calibrated stackup impedance verifier is implemented' }
      : { status: 'NOT_RUN', reason: 'Impedance is outside the measured PCB verification scope' },
    CURRENT_CARRYING: (pcb.powerNets || []).some?.(net => net && typeof net === 'object' && net.currentA != null)
      ? { status: 'NOT_VERIFIED', reason: 'Trace width does not prove declared current capacity' }
      : { status: 'NOT_RUN', reason: 'Current capacity is outside the measured PCB verification scope' } };
}

/** Pure decision: eligibility never promotes an old partial receipt by itself. */
export function evaluatePcbCompletion({ target = 'partial', final, state, constraints = {}, operations = [],
  requiredQuality, inputsCurrent, filesCurrent } = {}) {
  if (!['partial', 'pcb'].includes(target)) throw Error('Completion target must be partial or pcb');
  const pcb = constraints.pcb || constraints, checks = [];
  const add = (rule, condition, reason, detail = {}) => checks.push({ rule, status: condition ? 'PASS' : 'NOT_VERIFIED',
    ...(condition ? {} : { reason }), ...detail });
  const wf = state?.workflow, review = wf?.currentReview, approval = wf?.routingApproval;
  const identity = completionVerifierIdentity();
  add('PLACEMENT_ONLY_EXCLUDED',!state?.bindings?.placementOnly&&!Object.hasOwn(pcb,'placementOnly'),
    'Placement-only authorization cannot produce PCB_VERIFIED; original engineering blockers remain required');
  add('DIAGNOSTIC_THICKNESS_ROUTING_EXCLUDED',!state?.bindings?.diagnosticThicknessRouting&&!Object.hasOwn(pcb,'diagnosticThicknessRouting')
    &&!review?.diagnosticThicknessAcceptance&&!approval?.diagnosticThicknessAuthorizationSha256,
    'Diagnostic thickness-routing admission cannot produce PCB_VERIFIED');
  add('CURRENT_FINALIZE', final?.ok === true && ['PARTIAL_VERIFIED', 'PCB_VERIFIED'].includes(final.finalStatus)
    && final.revision === state?.revision && final.geometryHash === state?.geometryHash
    && final.projectPath === state?.bindings?.projectPath, 'Cold finalization is missing, failed or stale');
  add('CURRENT_COMPLETION_VERIFIER', identity.stable && stableStringify(final?.completionVerifier) === stableStringify(identity),
    'Completion verifier changed or is not bound to this receipt');
  add('INPUT_HASHES', inputsCurrent === true, 'Task input hashes changed or were not checked');
  add('PROJECT_HASHES', filesCurrent === true, 'Closed native project manifest changed or was not checked');
  add('SETTLED_ACTIONS', state?.status !== 'RECOVERY_REQUIRED' && Array.isArray(operations)
    && unresolvedWrites(operations).length === 0, 'Native writes require reconciliation');
  add('CLOSED_COLD_SESSION', confirmedSessionClose(final?.coldSessionClose, final?.coldSessionClose?.sessionId),
    'Cold-audit session closure is not confirmed');
  add('COLD_SESSION_LIFECYCLE', confirmedColdLifecycle(final), 'Writer closure and a distinct new cold-open session are not confirmed');
  add('COLD_GEOMETRY', final?.coldOpenConsistent === true && final.countsConsistent === true
    && final.readIntegrity?.complete === true && final.fingerprintPrecisionMil === .0001
    && validHash(final.afterPhysicalHash) && final.afterPhysicalHash === final.beforePhysicalHash,
    'Cold object readback is incomplete or inconsistent');
  if(operations.some(op=>op.kind==='commit'&&op.action==='modify_pad_heatwelding')
    ||final?.beforePadHeatWeldingHash!==undefined||final?.afterPadHeatWeldingHash!==undefined)
    add('COLD_PAD_HEATWELDING',final?.padHeatWeldingConsistent===true&&validHash(final.beforePadHeatWeldingHash)
      &&final.beforePadHeatWeldingHash===final.afterPadHeatWeldingHash,'Cold pad thermal readback is missing or inconsistent');
  add('ROUTING_AUTHORIZED', wf?.reviewRequired === true && wf.stage === 'ROUTING' && approval?.approved === true
    && typeof approval.source === 'string' && approval.source.trim().length > 0
    && !!review?.reviewId && approval.reviewId === review.reviewId && approval.layoutFingerprint === review.layoutFingerprint
    && ['sourceHash', 'netlistSha256', 'constraintsSha256'].every(key => review.bindings?.[key] === state.bindings?.[key])
    && requiredQuality?.routingAuthorization?.enforced === true && requiredQuality.routingAuthorization.allowed === true,
    'Current layout review and explicit routing approval are not bound to the frozen board');
  const diagnostic = pcb.diagnosticRouting || review?.diagnosticException || review?.diagnosticAcceptance
    || review?.diagnosticBinding || approval?.diagnosticExceptionHash;
  add('DIAGNOSTIC_ROUTING_EXCLUDED', !diagnostic, 'Diagnostic exceptions prohibit full PCB verification');
  add('NATIVE_DRC_ZERO', final?.drc?.checked === true && final.drc.total === 0 && final.drc.byType
    && typeof final.drc.byType === 'object' && Object.values(final.drc.byType).every(count => count === 0),
    'Current native DRC is unavailable or reports errors');
  add('ENDPOINT_CONNECTIVITY', final?.unfinished?.totals?.unconnected === 0&&(final?.unfinished?.totals?.notVerified??0)===0
    && Array.isArray(final.unfinished.unconnectedNets) && final.unfinished.unconnectedNets.length === 0,
    'Actual pad endpoints include unconnected or mechanically unverified nets');
  for (const rule of ['INDEPENDENT_NETLIST', 'NET_TOPOLOGY_READBACK', 'COMPONENT_IDENTITY', 'PROJECT_CONSTRAINTS'])
    add(rule, pass(final?.checks?.[rule]), 'Required cold check did not pass: ' + rule);
  const declaredProject = final?.checks?.PROJECT_CONSTRAINTS?.project;
  add('DECLARED_PROJECT_REQUIREMENTS', declaredProject?.ok === true && Array.isArray(declaredProject.checks)
    && declaredProject.checks.every(pass), 'A declared hard project requirement is unverified or failed');
  add('ROUTING_GEOMETRY', final?.checks?.ROUTING_GEOMETRY?.ok === true, 'Native routing geometry did not pass');
  add('REQUIRED_COPPER_QUALITY', requiredQuality?.ok === true && requiredQuality.status === 'PASS'
    && Array.isArray(requiredQuality.checks) && requiredQuality.checks.length > 0 && requiredQuality.checks.every(accepted),
    'Shared required native copper verification did not pass', { checks: requiredQuality?.checks || [] });
  add('REQUIRED_QUALITY_BINDING', final?.requiredQuality?.schema === 'pcb-required-quality/v1'
    && requiredQuality?.schema === 'pcb-required-quality/v1'
    && hashKeys.every(key => validHash(requiredQuality?.[key]) && final.requiredQuality[key] === requiredQuality[key]),
    'Required verifier, policy, circuit or native artifact differs from the bound receipt');
  const grounds = requiredQuality?.resolvedContract?.ground || requiredQuality?.contract?.ground;
  if (grounds?.mode === 'pour-only' && grounds.nets?.length
    || !grounds && pcb.gndByPour !== false && pcb.groundNets?.length)
    add('GROUND_POUR_CONNECTIVITY', pass(final?.checks?.GROUND_POUR_CONNECTIVITY), 'Ground pours lack current cold connectivity evidence');
  else if (grounds || pcb.gndByPour === false)
    checks.push({ rule: 'GROUND_POUR_CONNECTIVITY', status: 'NOT_APPLICABLE', reason: 'No pour-only ground net is required' });
  else add('GROUND_POUR_CONNECTIVITY', false, 'Ground applicability lacks a current bound copper contract');
  const tears = requiredQuality?.checks?.find(check => check.rule === 'TEARDROP_GEOMETRY');
  if (pass(tears) && tears.applicable === 0) checks.push({ rule: 'TEARDROP', status: 'NOT_APPLICABLE', reason: 'Actual copper has no applicable narrowing junctions' });
  else add('TEARDROP', pass(final?.checks?.TEARDROP) && pass(tears), 'Applicable junctions lack independent current teardrop proof');
  const applicability = applicableChecks(final, constraints);
  for (const rule of ['DIFFERENTIAL_PAIR', 'EQUAL_LENGTH']) checks.push({ rule, ...applicability[rule] });
  for (const rule of ['IMPEDANCE', 'CURRENT_CARRYING']) if (applicability[rule]?.status === 'NOT_VERIFIED')
    checks.push({ rule, ...applicability[rule] });
  add('NO_UNVERIFIED_CHECKS', Array.isArray(final?.notVerified) && final.notVerified.length === 0,
    'Finalization retains unverified checks', { pending: final?.notVerified || [] });
  const blockers = checks.filter(check => !accepted(check)), eligible = blockers.length === 0;
  return { schema: 'pcb-interactive-completion/v1', target, eligible,
    status: target === 'pcb' ? eligible ? 'PCB_VERIFIED' : 'NOT_VERIFIED' : final?.finalStatus || 'NOT_VERIFIED',
    checks, blockers, applicability };
}

function sourceHash(directory) {
  const hash = crypto.createHash('sha256');
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      need(!entry.isSymbolicLink(), 'Source input cannot contain symbolic links');
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else { hash.update(path.relative(directory, full).replaceAll('\\', '/') + ':'); hash.update(fs.readFileSync(full)); hash.update('\n'); }
    }
  };
  walk(directory);
  return hash.digest('hex');
}

/** Recompute against the frozen native file and hash-bound cold board, never a JSON success label. */
export function verifyCompletionRequiredQuality(taskId, final, constraints = {}) {
  let inputsCurrent = false, filesCurrent = false, frozenNativeCurrent = null;
  try {
    const state = requireState(taskId), dirs = taskDirs(taskId), task = readJson(dirs.taskFile);
    need(final?.projectPath === state.bindings?.projectPath && final.revision === state.revision,
      'Finalization does not belong to the current task project and revision');
    need(confirmedSessionClose(final.coldSessionClose, final.coldSessionClose?.sessionId), 'Cold session closure is not confirmed');
    need(confirmedColdLifecycle(final), 'Writer closure and a distinct new cold-open session are not confirmed');
    currentProjectFiles(final.projectPath, final.deliveryFiles); filesCurrent = true;
    if (task._sourceTaskFile) {
      need(path.isAbsolute(task._sourceTaskFile), 'Original task path is not absolute');
      const original = readJson(task._sourceTaskFile);
      const fields = ['schema', 'taskId', 'source', 'netlist', 'constraints', 'output', 'runtime', 'mode', 'layers', 'budget',
        'authoringMode', 'adoptedLayoutReview', 'adoptedLayoutOperations'];
      need(original.taskId === taskId && fields.every(key => stableStringify(original[key]) === stableStringify(task[key])),
        'Original task declaration changed from its bound task snapshot');
    }
    const base = task._sourceTaskFile ? path.dirname(task._sourceTaskFile) : dirs.base;
    for (const key of ['netlist', 'constraints']) {
      const expected = state.bindings?.[key === 'netlist' ? 'netlistSha256' : 'constraintsSha256'];
      if (!task[key] && !expected) {
        if (key === 'constraints') need(stableStringify(constraints) === stableStringify({}), 'Unbound constraints were supplied');
        continue;
      }
      need(typeof task[key] === 'string' && task[key], 'Missing current ' + key + ' input');
      const file = path.resolve(base, task[key]);
      need(hashFile(file) === expected, 'Changed ' + key + ' input');
      if (key === 'constraints') need(stableStringify(readJson(file)) === stableStringify(constraints), 'Supplied constraints differ from the current input');
    }
    const source = path.resolve(base, task.source || '');
    need(validHash(state.bindings?.sourceHash) && sourceHash(fs.statSync(source).isDirectory() ? source : path.dirname(source)) === state.bindings.sourceHash,
      'Changed or unbound source project');
    inputsCurrent = true;
    const readEvidence = (reference, label) => {
      need(reference && path.isAbsolute(reference.path), 'Missing current ' + label + ' evidence');
      const relative = path.relative(dirs.evidenceDir, reference.path);
      need(relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
        && hashFile(reference.path) === reference.sha256, label + ' evidence is outside this task or changed');
      const evidence = readJson(reference.path);
      need(evidence.taskId === taskId && evidence.revision === final.revision && evidence.sessionId === final.coldSessionClose.sessionId,
        label + ' evidence task, revision or session differs');
      return evidence;
    };
    frozenNativeCurrent = false;
    const reference = final.coldBoardEvidence, snapshot = readEvidence(reference, 'Cold board'), board = snapshot.board;
    need(board?.readIntegrity?.complete === true && final.fingerprintPrecisionMil === .0001
      && physicalHash(board, { nativePrecision: true }) === final.afterPhysicalHash, 'Cold board geometry is not bound to finalization');
    if(final.beforePadHeatWeldingHash!==undefined||final.afterPadHeatWeldingHash!==undefined)
      need(validHash(final.beforePadHeatWeldingHash)&&final.padHeatWeldingConsistent===true
        &&final.beforePadHeatWeldingHash===final.afterPadHeatWeldingHash
        &&padHeatWeldingHash(board)===final.afterPadHeatWeldingHash,'Cold pad thermal snapshot is not bound to finalization');
    const { file } = readBoundNative(taskId, board);
    need(validHash(snapshot.nativePcbSha256) && snapshot.nativePcbSha256 === hashFile(file),
      'Native PCB bytes changed after cold observation or are not bound to that observation');
    frozenNativeCurrent = true;
    const nativeDrc = normalizeDrcReport(board.drc, board.drcError, board.drcUnavailable);
    need(nativeDrc.checked && final.drc?.checked === true && nativeDrc.total === final.drc.total
      && stableStringify(nativeDrc.byType) === stableStringify(final.drc.byType)
      && (final.drc.unconnectedObjectsByNet === undefined
        || stableStringify(nativeDrc.unconnectedObjectsByNet) === stableStringify(final.drc.unconnectedObjectsByNet)),
      'Cold native DRC is missing or differs from its receipt; actual zero-error native DRC is required for acceptance');
    const netlists = readEvidence(final.netlistEvidence, 'Cold netlist');
    const netlistChecks = verifyFinalNetlists(taskId, board, netlists.exported);
    const logicalChecks = ['INDEPENDENT_NETLIST', 'NET_TOPOLOGY_READBACK', 'COMPONENT_IDENTITY'];
    const netlistsCurrent = logicalChecks.every(rule => pass(netlistChecks[rule])
      && stableStringify(netlistChecks[rule]) === stableStringify(netlists.checks?.[rule])
      && stableStringify(netlistChecks[rule]) === stableStringify(final.checks?.[rule]));
    const projectConstraints = verifyProjectNative(taskId, board, constraints, { layoutOnly: false });
    const circuit = projectCircuit(taskId, constraints), contract = buildRequiredPcbPolicy(circuit);
    const cold = { pcb: { drcPassed: nativeDrc.total === 0,
      drcCount: nativeDrc.total, copperLayers: board.copperLayers,
      ground: (board.pours || []).map(pour => ({ net: pour.net, layer: pour.layerId, fillCount: pour.fillCount })) } };
    const teardropOptions = finishClearanceOptions(constraints, { requireExplicitClearance: false });
    const quality = verifyRequiredPcbFile(file, circuit, { cold, teardropOptions, coldBinding: { pcbSha256: hashFile(file),
      coldEvidenceSha256: objectHash(cold), inputSha256: objectHash(circuit), contractSha256: objectHash(contract) } });
    quality.checks.push({ rule: 'CURRENT_NETLIST_EVIDENCE', status: netlistsCurrent ? 'PASS' : 'NOT_VERIFIED', checks: netlistChecks,
      ...(!netlistsCurrent ? { reason: 'Cold independent netlist, topology or identity evidence differs from current recomputation' } : {}) });
    quality.checks.push({ rule: 'CURRENT_PROJECT_REQUIREMENTS', status: projectConstraints.status === 'PASS' ? 'PASS' : 'NOT_VERIFIED',
      project: projectConstraints });
    if (state.reconstruction) {
      const ground = verifyReconstructedGroundCold(taskId, board, constraints, final.drc,
        final.coldOpenConsistent === true && final.beforePhysicalHash === final.afterPhysicalHash
          && final.padHeatWeldingConsistent === true);
      const groundCurrent = ground.status === 'PASS'
        && stableStringify(ground) === stableStringify(final.checks?.GROUND_POUR_CONNECTIVITY);
      quality.checks.push({rule: 'CURRENT_RECONSTRUCTED_GROUND', status: groundCurrent ? 'PASS' : 'NOT_VERIFIED', ground});
      quality.ok = quality.ok && groundCurrent;
    }else{
      const commits=readOperations(taskId).filter(r=>r.kind==='commit'),repairs=commits.filter(r=>r.action==='repair_ground_access');
      const plans=repairs.map(r=>{need(validHash(r.diff?.planHash),'Ground repair commit lacks a valid plan hash');
        return readJson(path.join(taskDirs(taskId).candidatesDir,'ground-'+r.diff.planHash+'.json'));});
      if(plans.some(p=>p.accessMode!=='reservation-only')){
        const application=[...commits].reverse().find(r=>r.action==='apply_pours');
        need(validHash(application?.diff?.planHash),'Additive ground replay lacks the initial pour hash');
        const initial=readJson(path.join(taskDirs(taskId).candidatesDir,'ground-'+application.diff.planHash+'.json'));
        const ground=verifyGroundRepairReplay(taskId,board,constraints,initial,final.drc,
          final.coldOpenConsistent===true&&final.beforePhysicalHash===final.afterPhysicalHash&&final.padHeatWeldingConsistent===true);
        const groundCurrent=ground?.status==='PASS'&&stableStringify(ground)===stableStringify(final.checks?.GROUND_POUR_CONNECTIVITY);
        quality.checks.push({rule:'CURRENT_ADDITIVE_GROUND',status:groundCurrent?'PASS':'NOT_VERIFIED',ground});
        quality.ok=quality.ok&&groundCurrent;
      }
    }
    quality.ok = quality.ok && netlistsCurrent && projectConstraints.status === 'PASS';
    if (!quality.ok) quality.status = 'NOT_VERIFIED';
    return { ...quality, teardropOptions, inputsCurrent, filesCurrent, frozenNativeCurrent, revision: final.revision, geometryHash: final.geometryHash,
      coldBoardEvidence: reference, netlistEvidence: final.netlistEvidence,
      routingAuthorization: routingPermission(state, board, constraints) };
  } catch (error) {
    return { schema: 'pcb-required-quality/v1', ok: false, status: 'NOT_VERIFIED', inputsCurrent, filesCurrent, frozenNativeCurrent,
      checks: [{ rule: 'CURRENT_COMPLETION_EVIDENCE', status: 'NOT_VERIFIED', reason: String(error.message || error) }] };
  }
}
