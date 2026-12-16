/**
 * 阶段 05 · PCB —— 原生导入/直建、布局、Node迷宫布线、实际铜箔与DRC验收。
 *
 * 关键实测事实（2026-09-30，4.1.69，四组对照实验）：
 * - 以下为旧版默认 importChanges() 的历史观察；既有工程入口现使用经API文档确认的 force=true 并读回件数。
 * - pcb_Document.importChanges() 返回 true 但**不生效**：它会弹"确认导入信息"对话框等人工点
 *   "应用修改"（RPC 在弹窗打开时即返回 true），headless 无人点 → 什么都没导入。
 *   （长会话/冷启动/可见窗口/全新工程四组均复现；可见窗口坐标点击可人工代点，已验证生效）
 * - 替代路线（本阶段采用，全程 headless 可跑）：
 *   ① 网表解析 pin→net + designator→uniqueId(gge#)
 *   ② PCB 直接放件（PCB_PrimitiveComponent.create）+ modify 写 designator/uniqueId/Channel ID
 *      Channel ID 按放置顺序预置 $1I(2+i)（sheet 占1号）——与导入引擎的计算结果一致
 *   ③ 焊盘逐个赋网络（PCB_PrimitivePad.modify {net}）
 *   ④ DRC 的 "Import Changes 网表比对" 规则为活比对：字段对齐后即通过，无需真的 importChanges
 * - autoLayout/autoRouting ≥4.1.66 可用；timeout 给10分钟级
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { invokeFile, invokeFileArgs, nodeEnv } from '../lib/lceda.mjs';
import { projectPlan } from '../lib/project-plan.mjs';
import { sameOutline, verifyProjectConstraints } from '../lib/project-constraints.mjs';
import { planLayout, verifyLayout } from '../lib/layout-only.mjs';
import { canonicalEdge, resolveConnectorOrientations, verifyConnectorOrientations } from '../lib/connector-orientation.mjs';
import { pcbDrcIsClean } from '../lib/quality.mjs';
import { trace, copper, routing, clearance, physical } from '../../scripts/rules.generated.mjs';
import { nativePcbGeometry } from '../../scripts/pcb-native-geometry.mjs';
import { buildRequiredPcbPolicy, bindRequiredNetRoles, copperLayerIds, planRequiredGroundStitches, planRequiredTeardrops, verifyRequiredPcbFile,requiredPolicy } from '../../scripts/pcb-required-quality.mjs';
import {assessRoute} from '../../scripts/pcb-route-repair.mjs';
import {routeAssessmentScore,compareRouteScores} from '../../scripts/pcb-route-score.mjs';
import {copperChangeFits} from '../../scripts/p2-pcbmaze.mjs';
import { cleanCopper } from '../../scripts/pcb-copper-style.mjs';
import { planSafeMicroCleanup,planTinyBendRepair } from '../../scripts/pcb-safe-cleanup.mjs';
import { planPlacementEscapes } from '../../scripts/pcb-placement-escapes.mjs';
import { brokenSignalNets, padCenterDeviation, healEndpointGaps } from '../../scripts/pcb-connectivity.mjs';
import { headerChannelAudit } from '../../scripts/pcb-header-channel.mjs';
import { channelCandidates, translateGeom } from '../../scripts/pcb-channel-layout.mjs';

const CODE = fileURLToPath(new URL('../code/05-pcb.js', import.meta.url));
const GND_CODE = fileURLToPath(new URL('../code/pcb-gnd-fanout.js', import.meta.url));
const TEARDROP_CODE = fileURLToPath(new URL('../code/pcb-apply-teardrops.js', import.meta.url));
const APPLY_CODE = fileURLToPath(new URL('../code/pcb-apply-route.js', import.meta.url));
const POUR_CODE = fileURLToPath(new URL('../code/pcb-pour-create.js', import.meta.url));
const FINAL_DRC_CODE = fileURLToPath(new URL('../code/pcb-final-drc.js', import.meta.url));
const NATIVE_REROUTE_CODE = fileURLToPath(new URL('../code/pcb-native-reroute.js', import.meta.url));
const REPLACE_CODE = fileURLToPath(new URL('../code/pcb-replace-lines.js', import.meta.url));
const SYNC_CODE = fileURLToPath(new URL('../code/p2-sync-channels.js', import.meta.url));
const ROUTE_WORKER = fileURLToPath(new URL('../../scripts/pcb-route-worker.mjs', import.meta.url));
const APPLY_LAYOUT_CODE = fileURLToPath(new URL('../code/pcb-apply-layout.js', import.meta.url));
const PROJECT_RULES_CODE = fileURLToPath(new URL('../code/pcb-project-rules.js', import.meta.url));

/* 一个布线种子跑在独立 node 子进程里；参数/结果走文件（焊盘+网络数 MB，不适合走 argv） */
function runRouteWorker(dir, args, seed) {
  const tag = String(seed).replace(/[^A-Za-z0-9_.-]/g, '_');
  const inFile = path.join(dir, `route-seed${tag}-args.json`);
  const outFile = path.join(dir, `route-seed${tag}-result.json`);
  fs.writeFileSync(inFile, JSON.stringify(args), 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ROUTE_WORKER, inFile, outFile], { stdio: ['ignore', 'ignore', 'pipe'], env: nodeEnv(), windowsHide: true });
    // The search deadline is enforced inside A*/flood. Independent physical
    // assessment and checkpoint serialization need their own bounded grace.
    const watchdog=setTimeout(()=>{child.kill();reject(new Error(`seed ${seed} 离线计算及终验超过预算，已终止子进程；检查点仅供诊断，未写EDA铜箔`));},(args.repair?.timeBudgetMs??requiredPolicy.routing.repair.timeBudgetMs)+120000);
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', e=>{clearTimeout(watchdog);reject(e);});
    child.on('exit', (code) => {
      clearTimeout(watchdog);
      if (code !== 0) return reject(new Error(`seed ${seed} exit ${code}: ${err.slice(-400)}`));
      try {
        const r = JSON.parse(fs.readFileSync(outFile, 'utf8'));
        // 参数、结果及每轮候选均留档；失败时可独立复现，不删除搜索证据。
        resolve(r);
      } catch (e) { reject(e); }
    });
  });
}

export default {
  id: '05',
  name: 'pcb',
  desc: '导入/直建 PCB → 布局 → 工作流 Node 迷宫计算路线 → EDA 图元写入/铺铜 → 原生 DRC 与实际铜箔验收',
  needsSession: true,

  async run(ctx) {
    const exportDir = ctx.state.exportDir;
    if (!exportDir) return { ok: false, error: 'missing exportDir in state（需先跑 stage03 或用 --project 续跑）' };

    /* 默认用【工作流自己的布局算法】（ours）：坐标由 normalizeCircuit 的 autoPlace 算出，
       确定、可复现。改默认值的原因（2026-10-20 实测）：原生 autoLayout() 会覆盖这些坐标、
       每次跑出来的排布都不同，同一块板一次 48/48、一次 42/48，布线成功率随布局随机波动。
       电路描述里显式写 pcb.layoutEngine='native' 时仍尊重调用方选择。 */
    /* 2026-10-20 STM32 板复核：此前 ours 从未真正生效（引擎没传进编辑器，实际一直是 native）。
       真正跑 ours 后种子 0 补救 12 轮仍失败 7 网、种子 1 失败 15 网；native 两次分别 0 和 6。
       默认恢复为实际验证过能布通的 native；需要确定性布局时在电路里写 pcb.layoutEngine='ours'。 */
    const engine = (ctx.circuit?.pcb?.layoutEngine) || 'native';
    ctx.log(ctx.circuit.pcb?.layoutOnly ? '  板框→源器件/焊盘网络→仅布局→保存与读回…' : '  板框→源器件/焊盘网络→布局(' + engine + ')→Node迷宫布线→铺铜→DRC…');
    /* 参数落盘后走文件传给编辑器：电路 JSON 内联进命令行会撞 Windows 32767 字符上限
       （35 器件即报 spawn ENAMETOOLONG，2026-10-20 实测）。落盘位置随运行留档。 */
    const argsDir = path.join(ctx.runDir, '05-pcb');
    fs.mkdirSync(argsDir, { recursive: true });
    const pcbArgsFile = path.join(argsDir, 'args.json');
    /* 引擎必须显式传给编辑器侧：05-pcb.js 缺省是 native，曾导致这里日志写 ours、
       实际却跑原生 autoLayout，同一输入两次布局完全不同（STM32 板 48/48 → 42/48）。 */
    /* channel = 工作流自己的通道布局：编辑器侧不做原生 autoLayout（传 ours 只保留放件初始坐标），
       布局由本阶段在 Node 侧算好再写回。 */
    const requiredContract = buildRequiredPcbPolicy(ctx.circuit);
    if (!requiredContract.ok) return {ok:false,error:'必需规则输入无效',detail:requiredContract};
    ctx.reporter.stage('05-required-contract',requiredContract);
    const circuitForEda = { ...ctx.circuit, pcb: { ...(ctx.circuit?.pcb || {}),
      groundNets:requiredContract.ground.nets, powerNets:requiredContract.powerNets,
      layoutEngine: engine === 'channel' ? 'ours' : engine,
      connectors:ctx.circuit.pcb?.layoutOnly||engine==='ours'?[]:(ctx.circuit.pcb?.connectors||[]).map(c=>({...c,edge:canonicalEdge(c.edge)})) } };
    fs.writeFileSync(pcbArgsFile, JSON.stringify({ circuit: circuitForEda, exportDir, buildOnly: true,
      rules: { trace, copper, routing, clearance, physical } }, null, 2), 'utf8');
    const r = await invokeFileArgs(ctx.sessionId, CODE, {
      argsFile: pcbArgsFile,
      timeoutMs: 900_000, exe: ctx.exe, label: '05/pcb',
    });
    if (!r.ok) return { ok: false, error: r.error, needsReconcile: r.needsReconcile, hint: 'CLI 超时≠操作取消：先 session list 对账再续' };
    let v = r.value || {};
    if (v.error) return { ok: false, error: v.error, detail: { drcBuild: v.drcBuild, drcFinal: v.drcFinal, checkpoints: v.checkpoints, settleRetries: v.settleRetries, stack: v.stack } };
    if (!Array.isArray(v.actualOutline)) return { ok: false, error: '缺少真实板框读回，停止布线' };
    if (ctx.circuit.pcb.outlineEstimated !== true && !sameOutline(ctx.circuit.pcb.outline, v.actualOutline)) return { ok: false, error: '已有PCB板框与输入机械约束不一致，停止布线' };
    if (ctx.circuit.pcb.outlineEstimated === true) ctx.circuit.pcb.outline = v.actualOutline;
    /* 编辑器侧按排针重定了板框：离线布线边界、铺铜、丝印都必须跟着用新板框 */
    if (Array.isArray(v.headerFrame?.outline)) {
      ctx.circuit.pcb = { ...(ctx.circuit.pcb || {}), outline: v.headerFrame.outline };
      ctx.log(`  排针定框: ${v.headerFrame.pair.join('/')} 间距 ${v.headerFrame.spacing}mil · 板框 ${v.headerFrame.outlineMm.join('×')}mm`);
    } else if (v.headerFrame) ctx.log(`  排针定框跳过: ${v.headerFrame.skipped}`);
    if (Array.isArray(v.layoutTries) && v.layoutTries.length) {
      ctx.log(`  布局择优(拥塞/交叉): ${v.layoutTries.map((t) => t.success === false ? '失败' : (t.outside?.length ? `越界${t.outside.length}:` : '') + t.congestion + '/' + t.crossings).join(' · ')}`
        + ` → 取 ${v.layoutBest?.congestion ?? '?'}/${v.layoutBest?.crossings ?? '?'}` + (v.layoutRestored !== undefined ? `（回摆后复测拥塞 ${v.layoutRestored}）` : ''));
    }

    /* 调用仓库已有的八方向迷宫布线算法（p2-pcbmaze），不再依赖原生 autoRouting。
       规则、净空、45°和 GND 专层由引擎内部处理；工程输入只提供焊盘与网络。 */
    const pcbDir = path.join(ctx.state.projectDir, 'pcb');
    /* 必须选【工程索引声明的那个 PCB】，不能 readdirSync().find()：
       文件夹工程里除了真正的 PCB，还会带一个 doc_*.epcb2 库文档包（DEVICE/SYMBOL/FOOTPRINT），
       目录序恰好让 find() 先命中它 → 布线读错文件、焊盘全空。 */
    const pcbFile = pickPcbFile(pcbDir, ctx.state.projectPath);
    if (!pcbFile) return { ok: false, error: '找不到 PCB 原生文档' };
    let native = nativePcbGeometry(path.join(pcbDir, pcbFile), {layoutOnly:ctx.circuit.pcb?.layoutOnly===true});
    if(ctx.circuit.pcb?.layoutOnly){
      const planned=planLayout(native,ctx.circuit);
      ctx.reporter.stage('05-layout-plan',planned);
      const applied=await invokeFile(ctx.sessionId,fileURLToPath(new URL('../code/pcb-apply-placement.js',import.meta.url)),{args:{positions:planned.positions,exportDir},timeoutMs:240000,exe:ctx.exe,label:'05/placement-only'});
      ctx.reporter.stage('05-layout-applied',applied);
      if(!applied.ok||applied.value?.ok!==true)return {ok:false,error:'布局写入/预览失败',detail:applied};
      const previews=await invokeFile(ctx.sessionId,fileURLToPath(new URL('../code/pcb-layout-preview.js',import.meta.url)),{args:{exportDir},timeoutMs:60000,exe:ctx.exe,label:'05/layout-previews'});
      ctx.reporter.stage('05-layout-previews',previews);
      if(!previews.ok||previews.value?.ok!==true)return {ok:false,error:'顶底面布局预览失败',detail:previews};
      native=nativePcbGeometry(path.join(pcbDir,pcbFile),{layoutOnly:true});
      const layoutAudit=verifyLayout(native,ctx.circuit),constraints=verifyProjectConstraints(native,ctx.circuit);
      ctx.reporter.stage('05-layout-audit',{layoutAudit,constraints});
      return {ok:layoutAudit.ok&&constraints.ok,mode:'layout-only',layoutAudit,constraints,metrics:{components:layoutAudit.components,tracks:layoutAudit.trackCount,vias:layoutAudit.viaCount},preview:path.join(exportDir,'pcb-layout.png')};
    }
    if(engine==='ours'){
      // Reuse the same actual-footprint, two-face placement solver for routing
      // jobs; estimated normalize coordinates are only an initial proposal.
      const planned=planLayout(native,ctx.circuit);
      ctx.reporter.stage('05-routing-layout-plan',planned);
      const placed=await invokeFile(ctx.sessionId,fileURLToPath(new URL('../code/pcb-apply-placement.js',import.meta.url)),
        {args:{positions:planned.positions,exportDir},timeoutMs:240000,exe:ctx.exe,label:'05/routing-placement'});
      ctx.reporter.stage('05-routing-layout-applied',placed);
      if(!placed.ok||placed.value?.ok!==true)return {ok:false,error:'布线前实际封装布局写入失败',detail:placed};
      native=nativePcbGeometry(path.join(pcbDir,pcbFile));
      const layoutAudit=verifyLayout(native,ctx.circuit);ctx.reporter.stage('05-routing-layout-audit',layoutAudit);
      if(!layoutAudit.ok)return {ok:false,error:'布线前实际封装布局验收失败',detail:layoutAudit};
    }
    // No copper is generated before connector direction has been established.
    // If necessary, rebuild the placement with resolved, locked connector angles.
    const orientation=resolveConnectorOrientations(native,ctx.circuit);
    ctx.reporter.stage('05-connector-orientation-plan',orientation);
    if(!orientation.ok)return {ok:false,error:'接口插接方向未确认，停止布线',orientation};
    if(!orientation.aligned){
      circuitForEda.pcb.connectors=orientation.connectors;
      circuitForEda.pcb.rotations={...circuitForEda.pcb.rotations,...Object.fromEntries(orientation.connectors.filter(c=>c.rotation!=null).map(c=>[c.ref,c.rotation]))};
      fs.writeFileSync(pcbArgsFile,JSON.stringify({circuit:circuitForEda,exportDir,buildOnly:true,rules:{trace,copper,routing,clearance,physical}},null,2),'utf8');
      const corrected=await invokeFileArgs(ctx.sessionId,CODE,{argsFile:pcbArgsFile,timeoutMs:900000,exe:ctx.exe,label:'05/orient-connectors'});
      ctx.reporter.stage('05-connector-orientation-applied',corrected);
      if(!corrected.ok||corrected.value?.error)return {ok:false,error:'接口方向调整失败',needsReconcile:corrected.needsReconcile,detail:corrected};
      v=corrected.value;
      if(!sameOutline(ctx.circuit.pcb.outline,v.actualOutline))return {ok:false,error:'接口调整后板框不符'};
      native=nativePcbGeometry(path.join(pcbDir,pcbFile));
    }
    const orientationAudit=verifyConnectorOrientations(native,ctx.circuit);
    ctx.reporter.stage('05-connector-orientation-audit',orientationAudit);
    if(!orientationAudit.ok)return {ok:false,error:'实际接口朝向不符合板边外法线，停止布线',orientationAudit};
    const readiness=planPlacementEscapes(native,ctx.circuit);
    ctx.reporter.stage('05-routing-readiness',{ok:readiness.ok,reason:readiness.reason,error:readiness.error,...readiness.report});
    if(!readiness.ok)return {ok:false,error:'实际布局的逃线预检失败',detail:readiness};
    /* 通道布局必须在门禁之前：channel 引擎此时拿到的是放件初始坐标，
       器件本来就在排针外，先门禁会把还没做的布局判死。 */
    const plan = projectPlan(ctx.circuit);
    if (!plan.ok) return { ok: false, error: plan.errors.join('; '), projectPlan: plan };
    const initialBinding=bindRequiredNetRoles(native,ctx.circuit,requiredContract);
    if(!initialBinding.ok)return {ok:false,error:'布线前网络角色无法逐引脚绑定',detail:initialBinding};
    const actualGrounds=requiredContract.ground.mode==='pour-only'?initialBinding.contract.ground.nets:[];
    const ground = new Set(actualGrounds.map((n) => String(n).toUpperCase()));
    v.gndNets=actualGrounds;v.pourNet=actualGrounds[0];
    ctx.reporter.stage('05-project-plan', plan);
    if (plan.differentialPairs.length || plan.equalLengthGroups.length) {
      const groups = plan.equalLengthGroups.length && !plan.equalLengthGroups[0].paths
        ? [{ name: 'WORKFLOW_EQUAL_LENGTH', paths: plan.equalLengthGroups }] : plan.equalLengthGroups;
      const configured = await invokeFile(ctx.sessionId, PROJECT_RULES_CODE, {
        args: { differentialPairs: plan.differentialPairs, equalLengthGroups: groups }, timeoutMs: 120_000, exe: ctx.exe, label: '05/project-rules' });
      ctx.reporter.stage('05-rule-readback', configured);
      if (!configured.ok || configured.value?.ok !== true) return { ok: false, error: '项目网络规则未写入/读回: ' + JSON.stringify(configured.error || configured.value) };
    }
    /* 布线输入准备：布局候选试布和正式布线共用一份，保证两边口径一致 */
    const prepare = (geom) => {
      const bound=bindRequiredNetRoles(geom,ctx.circuit,requiredContract);
      if(!bound.ok)throw new Error('网络角色无法绑定');
      const byNet = new Map();
      for (const p of geom.pads) {
        if (!p.net || ground.has(String(p.net).toUpperCase())) continue;
        if (!byNet.has(p.net)) byNet.set(p.net, []);
        byNet.get(p.net).push(p.k);
      }
      const signalNets = [...byNet].map(([name, pins]) => ({ name, pins }));
      /* GND 不生成布线任务，但必须进入 netId 表：否则 initialCopper 里的 GND 预扇出
         会被画成“无主铜”，后续信号线会直接穿过它。 */
      const nets = [...actualGrounds.map(name => ({ name, pins: [] })), ...signalNets];
      /* pour-only 不预置普通地线。离线引擎按真实细间距焊盘预留铺铜出口；
         是否连通必须由后续真实铺铜和冷开 DRC 判定。 */
      const reserved = [];
      const outline = (ctx.circuit.pcb?.outline || []).filter((x) => typeof x === 'number');
      const xs = outline.filter((_, i) => i % 2 === 0), ys = outline.filter((_, i) => i % 2 === 1);
      const bounds = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
      const outlineSegs = [];
      for (let i = 0; i + 3 < outline.length; i += 2) outlineSegs.push({ x1: outline[i], y1: outline[i + 1], x2: outline[i + 2], y2: outline[i + 3] });
      if (outline[0] !== outline.at(-2) || outline[1] !== outline.at(-1)) outlineSegs.push({ x1: outline.at(-2), y1: outline.at(-1), x2: outline[0], y2: outline[1] });
      const protectedNets = [];
      const netWidths = Object.fromEntries(nets.map(n=>[n.name,bound.contract.routeWidths[n.name]]));
      const fanout=(ctx.circuit.pcb?.signalFanout||ctx.circuit.pcb?.groundAccess)?planPlacementEscapes(geom,ctx.circuit):null;
      if(fanout&&!fanout.ok)throw Error('信号/地出口预检失败: '+JSON.stringify(fanout.report||fanout.error));
      return { pads: geom.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})), nets, signalNets, outlineSegs, bounds, reserved, protectedNets,
        netWidths,neckExceptions:Object.fromEntries(bound.contract.powerNets.filter(p=>p.neckExceptions?.length).map(p=>[p.name,p.neckExceptions])),gridMil:ctx.circuit.pcb?.routeGridMil??1, dpPairs: plan.differentialPairs.map(p => [bound.mapping[p.positive],bound.mapping[p.negative]]),
        groundLayer: 15,groundNet:actualGrounds[0],octilinear:true,copperLayers:Number(v.layerPlan?.after)||2,
        repair:ctx.circuit.pcb?.routeRepair,priorityNets:bound.contract.powerNets.map(n=>n.name),signalFanout:ctx.circuit.pcb?.signalFanout,fanoutPlan:fanout?.report.outwardFanout,
        groundAccess:ctx.circuit.pcb?.groundAccess,groundAccessPlan:fanout?.report.groundAccess };
    };

    /* ── 通道布局（layoutEngine='channel'）────────────────────────────────
       自己的确定性布局：主控放通道中段若干采样位 → 其余 SMD 按“贴同网焊盘”贪心摆位 →
       每个候选都用真实布线器试布一次，取失败最少的。双排针板专用；识别不到排针对则跳过。 */
    if (engine === 'channel') {
      const plan = channelCandidates(native, { variants: Number(ctx.circuit?.pcb?.layoutVariants) || 4 });
      if (!plan.ok) ctx.log(`  通道布局跳过: ${plan.reason}`);
      else {
        ctx.log(`  通道布局: 通道 ${plan.channel.rect.x0}..${plan.channel.rect.x1} × ${plan.channel.rect.y0}..${plan.channel.rect.y1}`
          + ` · 候选 ${plan.candidates.length} 个（飞线总长 ${plan.candidates.map((c) => c.stats.lengthMil).join('/')}mil）`);
        const trials = await Promise.all(plan.candidates.map(async (c) => {
          const g2 = translateGeom(native, c.positions);
          const one = await runRouteWorker(argsDir, { ...prepare(g2), orderSeed: 0 }, `trial-${c.name}`);
          return { c, one, failed: one.report.failed.length };
        }));
        trials.sort((x, y) => x.failed - y.failed || x.c.stats.lengthMil - y.c.stats.lengthMil);
        const best = trials[0];
        v.channelLayout = { candidates: trials.map((t) => ({ name: t.c.name, failed: t.failed,
          failedNets: t.one.report.failed.map((x) => x.net), lines: t.one.lines.length, stats: t.c.stats })),
          picked: best.c.name, pickedStats: best.c.stats };
        ctx.log('  通道试布: ' + trials.map((t) => `${t.c.name}=${t.failed}失败/${t.one.lines.length}段`).join(' · '));
        const ap = await invokeFile(ctx.sessionId, APPLY_LAYOUT_CODE, {
          args: { positions: best.c.positions }, timeoutMs: 180_000, exe: ctx.exe, label: '05/channel-layout',
        });
        if (!ap.ok || ap.value?.ok !== true) {
          ctx.log(`  通道布局写入失败，沿用原布局: ${ap.error || JSON.stringify(ap.value).slice(0, 300)}`);
        } else {
          v.applyLayout = { moved: (ap.value.moved || []).length, skipped: ap.value.skipped };
          native = nativePcbGeometry(path.join(pcbDir, pcbFile));
          v.headerChannel = headerChannelAudit(native);
          ctx.log(`  通道布局已写入 ${(ap.value.moved || []).length} 个器件 · 复检越界 ${v.headerChannel.outside.length} 个`);
          if (!v.headerChannel.parallel || v.headerChannel.outside.length) {
            return { ok: false, error: '通道布局后仍有器件在两排针之外: ' + v.headerChannel.outside.join(' '),
              channelLayout: v.channelLayout, headerChannel: v.headerChannel, applyLayout: v.applyLayout };
          }
        }
      }
    }
    /* 布局门禁放在布线之前：双排针板有器件落在两排之外就是不能用的板，不值得再布线一小时。
       此时通道布局（若启用）已经写回，检查的是最终摆位。 */
    v.headerChannel = headerChannelAudit(native);
    if (ctx.circuit.pcb?.boardProfile === 'dual-header-core' && v.headerChannel.pair) {
      ctx.log(`  排针通道审查: ${v.headerChannel.pair.join('/')} ${v.headerChannel.parallel ? '平行' : '不平行'}`
        + ` · 越界 ${v.headerChannel.outside.length} 个${v.headerChannel.outside.length ? ': ' + v.headerChannel.outside.join(' ') : ''}`);
      if (!v.headerChannel.parallel || v.headerChannel.outside.length) {
        return { ok: false, error: `布局不合格：双排针${v.headerChannel.parallel ? '' : '不平行'}`
          + (v.headerChannel.outside.length ? `，${v.headerChannel.outside.length} 个器件在两排之外: ${v.headerChannel.outside.join(' ')}` : ''),
          headerFrame: v.headerFrame, headerChannel: v.headerChannel, layout: v.layout, channelLayout: v.channelLayout };
      }
    }
    const prepped = prepare(native);
    const { signalNets, nets, outlineSegs, bounds, reserved } = prepped;
    /* 多顺序重试：网格迷宫布线对任务顺序敏感 —— 同一块板换个顺序，卡住的网会变
       （实测：顺序 A 卡 BOOT0/BOOT1、顺序 B 卡 OSC_IN/OSC_OUT/NRST）。这是算法的
       固有性质，不是缺陷。所以跑若干种子、取失败最少的一次，而不是赌某一个顺序。
       一旦某个种子全布通就提前停，不做无谓的重跑。
       代价：每个种子约 3-18 分钟，上限 4 个种子；常规板第一个种子就收敛。 */
    /* 种子并行：单种子是纯 CPU，串行 2 种子约 15 分钟。STM32 板同一布局离线 6 个种子
       失败 7/7/6/9/6/5 —— 种子越多越可能碰到好顺序，所以按核数并行跑（同样墙钟、更多机会）。
       子进程起不来时退回串行。 */
    const nSeeds = Math.max(1, Math.min(6, Number(ctx.circuit?.pcb?.routeSeeds) || Math.min(4, os.cpus().length)));
    const ROUTE_SEEDS = Array.from({ length: nSeeds }, (_, i) => i);
    const routeStart = Date.now();
    let routed = null;
    const seedTries = [];
    const routeArgs = prepped;
    const take = (seed, one) => {
      const failed = one.report.failed.length,requiredFailures=one.report.acceptance.violations.length;
      seedTries.push({ seed, failed,requiredFailures,repair:one.report.repair, lines: one.lines.length, vias: one.vias.length, ms: one.wallMs ?? one.report.ms });
      if (!routed || compareRouteScores(routeAssessmentScore(prepped,one.report.acceptance),routeAssessmentScore(prepped,routed.report.acceptance))<0) routed = one;
      ctx.log(`  布线种子 ${seed}: 未布通 ${failed} 网，必需项 ${requiredFailures} 项（${one.lines.length} 段 / ${one.vias.length} 过孔）`);
    };
    let parallel = null;
    const workerResults = await Promise.allSettled(ROUTE_SEEDS.map((seed) => runRouteWorker(argsDir, { ...routeArgs, orderSeed: seed }, seed)));
    parallel = workerResults.map((r, i) => r.status === 'fulfilled' ? { seed: ROUTE_SEEDS[i], value: r.value } : null).filter(Boolean);
    workerResults.forEach((r, i) => { if (r.status === 'rejected') ctx.log(`  布线种子 ${i} 失败: ${r.reason.message}`); });
    if (!parallel.length) parallel = null;
    if (!parallel) return { ok:false,error:'所有布线子进程失败或超出预算；停止并保留检查点，不在主进程同步重跑',
      offlineOnly:true,checkpointDirectory:argsDir,failures:workerResults.map((r,i)=>({seed:ROUTE_SEEDS[i],reason:r.status==='rejected'?String(r.reason?.message||r.reason):'NO_RESULT'})) };
    parallel.forEach(({ seed, value }) => take(seed, value));
    const routeMs = Date.now() - routeStart;
    v.routeSeeds = seedTries;
    const routeFile = path.join(ctx.runDir, '05-route.json');
    fs.writeFileSync(routeFile, JSON.stringify(routed, null, 2), 'utf8');
    ctx.reporter.stage('05-route-repair',{seeds:seedTries,selected:routed.report.repair,acceptance:routed.report.acceptance});
    if(!routed.report.acceptance.ok || !routed.report.repair.ok)return {ok:false,error:'有界布线修复未通过必需项，尚未写入EDA铜箔',detail:routed.report};
    v.route = { success: routed.report.failed.length === 0, totalNetsCount: signalNets.length,
      successNetsCount: signalNets.length - routed.report.failed.length, failedNets: routed.report.failed.map((x) => x.net),
      routedLines: routed.lines.length, routedVias: routed.vias.length, wallMs: routeMs, engine: 'pcbRoute' };
    const applyArgsFile = path.join(argsDir, 'apply-args.json');
    const routePolicy=bindRequiredNetRoles(native,ctx.circuit,requiredContract);
    if(!routePolicy.ok)return {ok:false,error:'布线网络角色映射失败',detail:routePolicy};
    // Keep the independently assessed full route. Ground vias use the dedicated
    // ground-only writer; the ordinary copper writer still rejects ground.
    let applyRouteFile=routeFile;
    const groundAccessVias=prepped.groundAccessPlan?.enabled?prepped.groundAccessPlan.vias:[];
    if(groundAccessVias.length){
      applyRouteFile=path.join(argsDir,'signal-route.json');
      fs.writeFileSync(applyRouteFile,JSON.stringify({...routed,vias:routed.vias.filter(v=>!actualGrounds.includes(v.net))}),'utf8');
    }
    fs.writeFileSync(applyArgsFile, JSON.stringify({ routeFile:applyRouteFile, circuit: ctx.circuit,
      rules: { trace, copper, routing, clearance, physical },contract:routePolicy.contract,neckPads:native.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y})) }, null, 2), 'utf8');
    const applied = await invokeFileArgs(ctx.sessionId, APPLY_CODE, {
      argsFile: applyArgsFile,
      timeoutMs: 300_000, exe: ctx.exe, label: '05/apply-route',
    });
    if (!applied.ok || applied.value?.ok !== true) return { ok: false, error: applied.error || '布线结果写入失败', detail: applied.value };
    v.applyRoute = applied.value;
    if(groundAccessVias.length){
      const accessArgsFile=path.join(argsDir,'ground-access-args.json');
      fs.writeFileSync(accessArgsFile,JSON.stringify({contract:routePolicy.contract,stitches:groundAccessVias,exportDir}),'utf8');
      const access=await invokeFileArgs(ctx.sessionId,GND_CODE,{argsFile:accessArgsFile,timeoutMs:180_000,exe:ctx.exe,label:'05/ground-access-vias'});
      ctx.reporter.stage('05-ground-access-vias',access);
      if(!access.ok||access.value?.ok!==true)return {ok:false,error:'预规划地接入孔写入或保存失败',detail:access.value};
      v.groundAccess=access.value;
    }
    /* 用仓库已有的 cleanCopper 合并共线、拆分盘/孔节点、删除退化微段，
       再从原生结果重建线图元，避免 EDA 内部把 1mil 微段当成独立悬空线。 */
    const native2 = nativePcbGeometry(path.join(pcbDir, pcbFile));
    native2.pads=native2.pads.map(p=>({...p,x:p.rx??p.x,y:p.ry??p.y}));
    const cleanedRaw = cleanCopper({ pads: native2.pads, vias: native2.vias,
      lines: native2.lines.filter((l) => !ground.has(String(l.net).toUpperCase())) });
    /* 布线器输出有 1mil 级端点缺口（铜重叠但端点不重合），EDA 判为未连接：写回前补齐 */
    const healedGaps = healEndpointGaps(cleanedRaw, { pads: native2.pads, vias: native2.vias,
      accepts:(parts,others)=>copperChangeFits(parts,others,{pads:native2.pads,vias:native2.vias,outlineSegs,slots:[],netPairs:prepped.dpPairs}) });
    const cleanup = planSafeMicroCleanup({ ...native2, lines: healedGaps.lines }, {
      isGround: n => ground.has(String(n).toUpperCase()),
      assess: lines => assessRoute({ ...prepped, pads: native2.pads }, { lines, vias: native2.vias, report: { failed: [] } }),
    });
    ctx.reporter.stage('05-safe-microstub-plan', { ...cleanup, lines: undefined });
    if (!cleanup.ok) return { ok: false, error: '短线清理前的完整验收失败，停止替换', detail: cleanup };
    const tinyBends=planTinyBendRepair({...native2,lines:cleanup.lines},{isGround:n=>ground.has(String(n).toUpperCase()),assess:lines=>assessRoute({...prepped,pads:native2.pads},{lines,vias:native2.vias,report:{failed:[]}})});
    ctx.reporter.stage('05-tiny-bend-plan',{...tinyBends,lines:undefined});
    if(!tinyBends.ok)return {ok:false,error:'短折点修复前的完整验收失败，停止替换',detail:tinyBends};
    const cleaned = tinyBends.lines;
    const cleanedAssessment=assessRoute({...prepped,pads:native2.pads},{lines:cleaned,vias:native2.vias,report:{failed:[]}});
    ctx.reporter.stage('05-clean-copper-assessment',cleanedAssessment);
    if(!cleanedAssessment.ok)return {ok:false,error:'原生铜箔清理候选未通过必需项，停止替换',detail:cleanedAssessment};
    v.gapHeal = { healed: healedGaps.healed.length, detail: healedGaps.healed.slice(0, 40) };
    const lineFile = path.join(ctx.runDir, '05-clean-lines.json');
    fs.writeFileSync(lineFile, JSON.stringify(cleaned, null, 2), 'utf8');
    const replaceArgsFile = path.join(argsDir, 'replace-args.json');
    const expectedComponents = native2.docs.find(d => d.docType === 'PCB').recs.filter(r => r.type === 'COMPONENT')
      .map(r => ({ ref: r.body.attrs.Designator, x: r.body.x, y: r.body.y, rotation: r.body.angle ?? 0, layer: r.body.layerId }));
    fs.writeFileSync(replaceArgsFile, JSON.stringify({ lineFile, groundNets: actualGrounds,
      expectedLines: native2.lines, expectedVias: native2.vias, expectedComponents }, null, 2), 'utf8');
    const replaced = await invokeFileArgs(ctx.sessionId, REPLACE_CODE, {
      argsFile: replaceArgsFile, timeoutMs: 180_000, exe: ctx.exe, label: '05/replace-clean-lines',
    });
    if (!replaced.ok || replaced.value?.ok !== true) return { ok: false, error: replaced.error || replaced.value?.error || '清理布线替换或保存失败', detail: replaced.value };
    v.cleanCopper = { before: native2.lines.length, after: cleaned.length, result: replaced.value };
    v.anchorPads = { handledBy:'目标线宽搜索及同宽盘心收尾；最终原生文件独立验收' };
    v.stubCleanup = { removed: cleanup.removed, rejected: cleanup.rejected,tinyBends:tinyBends.repaired, method: 'HOST_PROVED_BEFORE_REPLACE' };
    const afterCleanup = nativePcbGeometry(path.join(pcbDir, pcbFile));
    const cleanupReadback = assessRoute({ ...prepped, pads: afterCleanup.pads.map(p => ({ ...p, x: p.rx ?? p.x, y: p.ry ?? p.y })) },
      { lines: afterCleanup.lines, vias: afterCleanup.vias, report: { failed: [] } });
    ctx.reporter.stage('05-clean-copper-readback', cleanupReadback);
    if (!cleanupReadback.ok) return { ok: false, error: '清理写入后的实际铜箔验收失败', detail: cleanupReadback };
    /* 离线布线器补救 12 轮仍布不通的网络交给原生 autoRouting 补布（保留已有铜，只布这些网）。
       STM32 板实测：4 个种子最好也剩 6 网，种子越往后越差（6/9/15/11），多跑种子收益很低。 */
    /* 默认关闭：STM32 板落盘复核两轮实测 0/4（自报 4/4）、0/16（900s），只耗时不出铜。
       pcb.nativeReroute=true 可重新打开。 */
    if (v.route.failedNets.length && ctx.circuit?.pcb?.nativeReroute !== true) {
      v.route.nativeRescue = { skipped: 'disabled by default (verified 0 nets gained)' };
    } else if (v.route.failedNets.length) {
      const copperLayers = Number(v.layerPlan?.after) || 2;
      const rr = await invokeFile(ctx.sessionId, NATIVE_REROUTE_CODE, {
        args: { nets: v.route.failedNets, layers: [1, 2, 15, 16].slice(0, copperLayers),
          cornerStyle: routing.defaultCornerStyle === 'DEGREE_90' ? 1 : 0 },
        /* STM32 板实测：无铺铜时补布 6 网耗时 788s；有铺铜时 600s 仍未返回 */
        timeoutMs: 1_500_000, exe: ctx.exe, label: '05/native-reroute',
      });
      const res = rr.value?.result || {};
      v.route.nativeRescue = { ok: rr.ok && rr.value?.ok === true, error: rr.error || rr.value?.error,
        nets: v.route.failedNets, result: res, wallMs: rr.value?.wallMs };
      ctx.log(`  原生补布 ${v.route.failedNets.length} 网: ${res.successNetsCount ?? '?'}/${res.totalNetsCount ?? '?'}`
        + (res.failedNets?.length ? ' 仍失败 ' + res.failedNets.join(',') : ''));
      /* 不能信 autoRouting 的计数：success 只表示“已启动”，STM32 板实测报 5/5 实际只给 1 网加了线。
         以落盘文件的逐焊盘连通为准。 */
      if (v.route.nativeRescue.ok) {
        const after = nativePcbGeometry(path.join(pcbDir, pcbFile));
        const isGround = (n) => ground.has(String(n || '').toUpperCase());
        const still = new Set(brokenSignalNets(after, { isGround, copperLayers }).map((b) => b.net));
        const left = v.route.failedNets.filter((n) => still.has(n));
        v.route.nativeRescue.verifiedRouted = v.route.failedNets.filter((n) => !still.has(n));
        v.route.nativeRescue.claimed = res.failedNets;
        ctx.log(`  原生补布落盘复核: 实际布通 ${v.route.nativeRescue.verifiedRouted.length}/${v.route.failedNets.length}`
          + (left.length ? ' 仍断开 ' + left.join(',') : ''));
        v.route.failedNets = left;
        v.route.successNetsCount = v.route.totalNetsCount - left.length;
        v.route.success = left.length === 0;
      }
    }
    /* 每个地网独立绑定其铜区；多个地网不能自动覆盖同一整板区域。 */
    if (plan.groundNets.length > 1 && ctx.circuit.pcb?.gndByPour !== false) {
      return { ok: false, error: '存在多个独立地网，须先声明各自铜区/连接策略；禁止自动把它们合并为同一铺铜: ' + plan.groundNets.join(', ') };
    }
    const pour = plan.groundNets.length && ctx.circuit.pcb?.gndByPour !== false ? await invokeFile(ctx.sessionId, POUR_CODE, {
      args: { netName: actualGrounds[0], layers: copperLayerIds(Number(v.layerPlan?.after)),
        outlinePath: ctx.circuit.pcb?.outline, replace: true },
      timeoutMs: 180_000, exe: ctx.exe, label: '05/pour',
    }) : { ok: true, value: { layers: [], created: [], skipped: [], pours: [], saved: true, reason: '未启用地网铺铜' } };
    if (!pour.ok) return { ok: false, error: pour.error || 'GND 铺铜创建失败', detail: pour.value };
    v.pour = { attempted: true, layers: pour.value.layers, created: [...(pour.value.created || []), ...(pour.value.skipped || [])],
      failed: pour.value.failed, pours: pour.value.pours, saved: pour.value.saved };

    /* 同一合同复核电源线宽；地网默认仅铺铜，禁止自动添加普通地线。 */
    const gndArgsFile = path.join(argsDir, 'gnd-args.json');
    const boundRequired=bindRequiredNetRoles(nativePcbGeometry(path.join(pcbDir,pcbFile)),ctx.circuit,requiredContract);
    if(!boundRequired.ok)return {ok:false,error:'无法绑定必需规则的实际网络',detail:boundRequired};
    const stitchPlan=planRequiredGroundStitches(nativePcbGeometry(path.join(pcbDir,pcbFile)),ctx.circuit);
    ctx.reporter.stage('05-ground-stitch-plan',stitchPlan);
    if(!stitchPlan.ok)return {ok:false,error:'地网缝合计划无法验证',detail:stitchPlan};
    fs.writeFileSync(gndArgsFile, JSON.stringify({ circuit: ctx.circuit,
      rules: { trace, copper, routing, clearance, physical }, exportDir, contract:boundRequired.contract,stitches:stitchPlan.vias }, null, 2), 'utf8');
    const g = await invokeFileArgs(ctx.sessionId, GND_CODE, {
      argsFile: gndArgsFile,
      timeoutMs: 900_000, exe: ctx.exe, label: '05/gnd-fanout',
    });
    if (!g.ok || g.value?.error) return { ok: false, error: g.error || g.value?.error || 'GND 扇出/泪滴阶段失败', detail: g.value };
    v.stitch = g.value.fanout;
    v.groundStitches=g.value.stitches;
    v.teardrops = g.value.teardrops;
    v.powerWidth = g.value.powerWidth;
    v.drcFinal = g.value.drcFinal;
    v.layerPlan = v.layerPlan;
    v.gndMetrics = g.value.metrics;
    v.gndTrackCount = g.value.metrics?.gndTrackCount;
    v.totalTrackCount = g.value.metrics?.trackCount;
    v.gndTrackPct = g.value.metrics?.gndTrackPct;
    v.shot = g.value.shot;

    const tearPlan=planRequiredTeardrops(nativePcbGeometry(path.join(pcbDir,pcbFile)),ctx.circuit);
    ctx.reporter.stage('05-teardrop-plan',tearPlan);
    if(!tearPlan.ok)return {ok:false,error:'存在无法生成合规泪滴的交界，须调整布局/出口后重布；不能缩小适用范围',detail:tearPlan};
    const tearArgsFile=path.join(argsDir,'teardrop-args.json');
    fs.writeFileSync(tearArgsFile,JSON.stringify({...tearPlan,exportDir}), 'utf8');
    const td=await invokeFileArgs(ctx.sessionId,TEARDROP_CODE,{argsFile:tearArgsFile,timeoutMs:300000,exe:ctx.exe,label:'05/teardrops'});
    ctx.reporter.stage('05-teardrop-apply',td);
    if(!td.ok || td.value?.ok!==true)return {ok:false,error:'泪滴铜箔写入失败',detail:td};
    v.teardrops=td.value;v.shot=td.value.shot;

    /* 本阶段只刷新当前会话；真正冷开由入口在 writer 关闭后统一进行。 */
    if (!pcbDrcIsClean(v.drcFinal) && ctx.state.projectPath) {
      const fv = await invokeFile(ctx.sessionId, FINAL_DRC_CODE, { timeoutMs: 120_000, exe: ctx.exe, label: '05/drc-refresh' });
      ctx.reporter.stage('05-final-drc', fv);
      if (fv.ok && fv.value) v.drcFinal = fv.value;
    }

    // 电气等价但Channel ID不同：使用真实原理图身份修正，不能把保留错误当DRC零错误。
    if (v.netlistErrorTolerated === true) {
      if (v.netlistEquivalence?.identical !== true) return { ok: false, error: '网表等价证据缺失，不能同步身份' };
      const sync = await invokeFile(ctx.sessionId, SYNC_CODE, {
        timeoutMs: 180_000, exe: ctx.exe, label: '05/identity-sync',
      });
      ctx.reporter.stage('05-identity-sync', { before: v.drcFinal, result: sync });
      if (!sync.ok || sync.value?.saved !== true || sync.value?.drcPassed !== true
          || !Array.isArray(sync.value?.drc) || sync.value.drc.length !== 0) {
        return { ok: false, error: '身份同步后PCB DRC仍未通过', detail: sync, needsReconcile: sync.needsReconcile };
      }
      v.drcFinal = { passed: true, count: 0, types: [] };
      v.netlistErrorTolerated = false;
    }

    /* 落盘后按原生文件复核：信号网络逐焊盘连通、盘心端点（未取整坐标）。
       EDA 的 Connection Error 只给出图元 ID，这里直接给出断开的网络和焊盘分组。 */
    let connectivity;
    try {
      const saved = nativePcbGeometry(path.join(pcbDir, pcbFile));
      const isGround = (n) => ground.has(String(n || '').toUpperCase());
      const copperLayers = Number(v.layerPlan?.after) || 2;
      const ghost = saved.lines.filter((l) => copperLayers < 4 && (l.layer === 15 || l.layer === 16)).length;
      connectivity = { copperLayers, ghostInnerLines: ghost,
        broken: brokenSignalNets(saved, { isGround, copperLayers }), center: padCenterDeviation(saved, { isGround }) };
      v.gndTrackCount=saved.lines.filter(l=>isGround(l.net)).length;
      v.totalTrackCount=saved.lines.length;v.gndTrackPct=saved.lines.length?100*v.gndTrackCount/saved.lines.length:0;
      v.gndMetrics={gndTrackCount:v.gndTrackCount,trackCount:saved.lines.length,viaCount:saved.vias.length,copperLayers};
      v.metrics={...v.metrics,trackCount:saved.lines.length,viaCount:saved.vias.length,copperLayers};
    } catch (e) {
      connectivity = { error: String(e.message || e) };
    }

    // 产物拷贝
    const outDir = path.join(ctx.runDir, '05-pcb');
    fs.mkdirSync(outDir, { recursive: true });
    const copied = [];
    const shot = path.join(exportDir, 'pcb.png');
    if (fs.existsSync(shot) && fs.statSync(shot).size > 0) { fs.copyFileSync(shot, path.join(outDir, 'pcb.png')); copied.push('pcb.png'); }

    const layout = v.layout || {};
    const route = v.route || {};
    const drcFinal = v.drcFinal || {};
    const routeTotal = route.totalNetsCount ?? route.totalNets;
    const routeOk = route.successNetsCount ?? route.routedNets;

    const failures = [];
    if (layout.success !== true) failures.push(`autoLayout failed: ${JSON.stringify(layout)}`);
    if (route.success !== true) failures.push(`离线布线未通过: ${JSON.stringify(route)}`);
    if (!pcbDrcIsClean(drcFinal)) failures.push(`最终 DRC 未通过 count=${drcFinal.count} types=${JSON.stringify(drcFinal.types)}`);
    /* 执行结果用于诊断；真正必需门禁另读最终原生文件。 */
    if (v.gndByPour && Array.isArray(v.gndNets) && v.gndNets.length) {
      const pour = v.pour || {};
      if (pour.attempted !== true) failures.push('GND 铺铜未执行');
      else if ((pour.failed || []).length) failures.push(`GND 铺铜失败 ${pour.failed.length} 层: ${JSON.stringify(pour.failed)}`);
      else if (!(pour.created || []).length) failures.push('GND 铺铜 0 层成功');
      else if ((pour.created || []).some((x) => !(x.fillCount > 0))) failures.push('GND 铺铜存在无填充层');
    }
    if ((v.stitch?.failed || []).length) failures.push(`GND 扇出失败 ${v.stitch.failed.length} 个: ${JSON.stringify(v.stitch.failed.slice(0, 12))}`);
    const requiredQuality=verifyRequiredPcbFile(path.join(pcbDir,pcbFile),ctx.circuit,{requireCold:false});
    ctx.reporter.stage('05-required-quality',requiredQuality);
    if(!requiredQuality.ok)failures.push('必需铜箔规则未通过: '+requiredQuality.checks.filter(c=>!['PASS','NOT_APPLICABLE'].includes(c.status)).map(c=>c.rule+':'+c.status).join('; '));
    if (connectivity.error) failures.push(`原生文件连通性复核失败: ${connectivity.error}`);
    if (connectivity.ghostInnerLines) failures.push(`${connectivity.copperLayers} 层板上有 ${connectivity.ghostInnerLines} 段走线落在不存在的内层`);
    else if (connectivity.broken.length) failures.push(`信号网络断开 ${connectivity.broken.length} 个: `
      + connectivity.broken.slice(0, 8).map((b) => `${b.net}(${b.islands}段)`).join(', '));
    const offCenter = Number(connectivity.center?.maxMil ?? v.gndMetrics?.offCenterMaxMil ?? 0);
    if (offCenter > Number(routing.padCenterToleranceMil)) failures.push(`焊盘中心端点最大偏差 ${offCenter}mil > ${routing.padCenterToleranceMil}mil`
      + (connectivity.center?.worst ? ` @${connectivity.center.worst.pad}` : ''));
    if (Number(ctx.circuit?.pcb?.layers) === 4 && v.layerPlan?.after !== 4) failures.push(`铜层设置失败: ${v.layerPlan?.after}`);
    if (!v.shot || v.shot.saved !== true) failures.push('PCB 截图未落盘');
    const constraints = verifyProjectConstraints(nativePcbGeometry(path.join(pcbDir, pcbFile)), ctx.circuit);
    ctx.reporter.stage('05-project-constraints', constraints);
    if (!constraints.ok) failures.push('项目约束未通过: ' + constraints.checks.filter(c => c.status !== 'PASS').map(c => c.rule + ':' + (c.reason || c.status)).join('; '));

    return {
      ok: failures.length === 0,
      error: failures.length ? failures.join(' ; ') : undefined,
      mode: v.mode,
      outlineId: v.outlineId,
      layerPlan: v.layerPlan,
      cornerStyle: v.cornerStyle,
      preFanout: v.preFanout,
      powerRules: v.powerRules,
      stubCleanup: v.stubCleanup,
      anchorPads: v.anchorPads,
      cleanCopper: v.cleanCopper,
      placed: v.placed,
      drcBuild: v.drcBuild,
      drcFinal: { passed: drcFinal.passed, count: drcFinal.count, types: drcFinal.types },
      netlistErrorTolerated: v.netlistErrorTolerated === true,
      netlistEquivalence: v.netlistEquivalence,
      layout, route, copied,
      /* GND 走铺铜的证据（2026-10-19）：走线计数 + 逐层铺铜填充结果。 */
      gnd: { byPour: v.gndByPour, nets: v.gndNets, pourNet: v.pourNet,
        gndTrackCount: v.gndTrackCount, totalTrackCount: v.totalTrackCount, gndTrackPct: v.gndTrackPct,
        pour: v.pour, stitch: v.stitch, planeStitches:v.groundStitches, metrics: v.gndMetrics },
      teardrops: v.teardrops,
      powerWidth: v.powerWidth,
      constraints, projectPlan: plan, requiredQuality,
      connectivity, gapHeal: v.gapHeal, headerFrame: v.headerFrame, headerChannel: v.headerChannel,
      layoutTries: v.layoutTries, layoutBest: v.layoutBest, layoutRestored: v.layoutRestored,
      metrics: {
        components: v.metrics?.comps?.length,
        trackCount: v.metrics?.trackCount,
        viaCount: v.metrics?.viaCount,
        nets: v.metrics?.nets,
        copperLayers: v.metrics?.copperLayers,
        routeNets: routeOk !== undefined ? `${routeOk}/${routeTotal}` : undefined,
        routeCompletionPct: routeTotal ? Math.round((routeOk / routeTotal) * 100) : undefined,
        layoutMs: layout.wallMs, routingMs: route.wallMs,
        drcFinalCount: drcFinal.count,
      },
    };
  },
};


/**
 * 在工程 pcb 目录里挑出【真正的 PCB 文档】。
 *
 * 为什么不能直接 find('.epcb2')：文件夹工程里除主 PCB 外，通常还有一个
 * doc_<hash>.epcb2 库文档包（内含 DEVICE / SYMBOL / FOOTPRINT 定义）。
 * readdirSync 的顺序恰好让它排在前面，find() 就会命中它 —— 结果是
 * 布线阶段读到一堆库定义、焊盘列表为空，且症状出现在很远的地方。
 *
 * 选取顺序：
 *   ① 工程索引 profile.pcbs 里声明的 title（权威真值）；
 *   ② 退而求其次：排除 doc_*.epcb2 后剩下的 .epcb2。
 */
export function pickPcbFile(pcbDir, projectPath) {
  const all = fs.existsSync(pcbDir) ? fs.readdirSync(pcbDir).filter((n) => n.endsWith('.epcb2')) : [];
  if (!all.length) return null;
  try {
    const idx = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
    const titles = Object.values(idx.profile?.pcbs || {}).map((x) => x.title).filter(Boolean);
    for (const t of titles) {
      const hit = all.find((n) => n === t + '.epcb2' || n === t);
      if (hit) return hit;
    }
  } catch { /* 索引读不到就走下面的兜底 */ }
  const nonDoc = all.filter((n) => !/^doc_[0-9a-f]+\.epcb2$/i.test(n));
  return (nonDoc.length ? nonDoc : all)[0] || null;
}
