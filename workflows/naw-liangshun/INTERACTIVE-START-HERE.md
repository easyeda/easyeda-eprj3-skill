# AI 交互式 PCB 工作流

已完整提交且保存的板仅因机器浮点表示改变粗几何摘要时，可使用
reconcile --refresh-saved-readback --request <JSON>。入口要求关闭 writer、无未决
写入、精确的旧/新摘要及保存回执绑定，重建最后原始增量并核对全部保护对象。
独立冷开关闭及所有原生文件字节不变后归档，再追加一次元数据修订。只接受机器
浮点差异，不放宽几何容差、不改原收据、不续预算；不适用于对象丢失或真实漂移。

已保存并批准的 ROUTING 可用 revise-adopted-input 提交
`pcb-routing-support-revision/v1`，仅追加尚缺的 groundPour/groundNets/gndByPour
或 finishing。地网和 pour-only 策略必须保持，覆盖全部实测铜层，尺寸满足当前
原生下限；已有显式设置不能覆盖。保存并确认关闭后生成新审阅，重新批准不带
预算。配置本身不证明接地、泪滴或制造通过，最终冷开和完整 DRC 仍必需。

服务组过渡计划的全部终位已通过独立冷开布局审阅并正式批准布线后，原旧位/终位
限制只保留为来源记录。每次须重证历史文件、源/网表/约束、审阅指纹、成功关闭及
全部终位；证据不足继续限制。真实服务和出口约束、当前完整布局/保护铜箔检查
不豁免。后续单件移动仍使布线批准失效，按 routing-placement-review 重新审查。

冷开后观察器按当前任务 `baseline.components` 等待器件集合完整载入，最多等待
30 秒后拒绝不符读回。当前官方 API 提供 `waitForDocumentReady` 时，先等待
该文档的正式加载屏障；返回失败立即拒绝。就绪探测返回和 `openDocument` 成功不代表后续图元集合
已经加载；数量未齐时不继续读层、焊盘或运行 DRC，也不能把空集合当完整板。
该等待不保存或修改工程，不改变几何哈希、输入、预算及最终冷开验收要求。

已声明电源的有界换层短颈通过 `powerNeckAdditions` 追加，不手改任务输入。
每项保留原 `pad/layer/minWidthMil/maxDistanceMil/maxLengthMil/reason`，另加
`postVia:{sourceLayer,via:{x,y,diameterMil,holeMil}}`，绑定源 SMD 层和精确独立孔。
同焊盘源层原声明必须存在，三个尺寸/范围/总长字段完全一致。准入与最终
宽度审计共用各层总长及实际接入证明；缺孔、异网、断线、错层、平面、超长
均拒绝。未创建孔的规划不能作为写入通过，先用完整方案证明后串行创建和读回。
该类型不扩大原预算或允许更小线宽/孔径，不改变旧格式或信号/地例外。

普通新增线段、过孔及连接路径沿用局部替换的工程内参数暂存与只读派发预检。
参数字节、PCB 身份、组件清单和完成回执通道均确认后才登记几何派发；未知
结果保留参数并先对账。新增 API 调用前记录写入已开始，部分创建不按未执行
结算。已有归属、尺寸/净空、预算及实际读回门禁不变，不扩大其他动作权限。

已有铜返工按实际原生铜层登记检查：双层仅 1/2，四层为 1/2/15/16。
涉及内层的完整或局部替换绑定 copperLayerIds，原生写前重新核对完整层清单。
地平面禁走、源网规则、精确归属、未选对象保护和保存读回不变；新增换层孔
必须真实接入至少两个实际铜层，不再错误地要求每次都连接顶层和底层。
不涉及内层的历史计划与旧保护哈希保持兼容，不据此扩展旧删除权限。

搜索已存在的焊盘/过孔接点时，`anchors` 同时列出接点和本层接触的旧线
真实身份；只有显式接点的局部斜向分支可越过同网旧线的接触包络。
裸露旧线端点仍执行原角度限制，远处同网铜、共线合并和穿越主干继续阻断。
这只是候选建议，完整准入、出口、线宽及原生读回始终必需。
相邻过孔组需将路径端点铜宽实际接触的每个孔都列入 `anchors`；
不能只列最近孔，也不能把整个同网过孔清单当成自由通道。

`create_via` 的历史原生返回可能仅有 ID。归属审阅只在原始请求哈希、
写前/写后板、完整铜增量及匹配的完成回执全部重证后恢复请求参数，继续
严格检查当前源码网络、尺寸和未锁定身份；不修改旧收据或按当前位置接管。

已保存并批准的 ROUTING 冷开遗漏极短线时，先保存完整只读差异，使用
`rework-adopted --reopen-loaded-source --request <JSON>`。请求 schema 为
`pcb-reopen-loaded-routing/v1`，绑定当前 revision/geometry/constraints、真实委托、
完整基线文件 path/sha256 和遗漏线及唯一同属性宿主的 lineIds。基线必须同时
匹配最新 commit 的物理哈希及已保存 checkpoint 的全部工程文件。入口不保存
不完整内存板；确认关闭并保留独立副本后，进入 ADOPTED_REWORK，旧批准失效、
预算不变。再用既有 `--repair-loaded-source` 精确返工，完整源码/API检查和
严格冷开网表审阅通过后重新批准。投影只供返工，不是缺铜验收豁免。
电气追加已保存、但尚待重新批准时，也可使用同一入口。`baselineEvidence`
指向当前审阅的 `routingElectrical` 事务。先复核审阅文件、关闭回执、完整项目
文件和旧批准，再用输入修订前一版的物理提交及检查点证明铜箔；返工保留新约束，
不沿用旧批准，不续期。

有界局部信号子集可使用完整重放已提交采用/附着替换所得的新铜归属；
原 adoption 铜、合并但无编辑证明、锁定或当前源码/API漂移对象不接管。
保留原授权、区域、预算、保护和补偿检查。采用替换的全部版本同时核对
区间重数，重复铜不能靠双向覆盖通过。

附着返工保存将保护长线在已有接点拆成新 ID 时，验证器必须核对完整区间
重数、全部非几何属性与源码/API，再重建旧分段用于保护证明并保留实际
清单。只有原对象已有完整归属才可沿已提交事务传递编辑归属。极短线丢失
仍需独立受控恢复及绑定完成回执，不能用拆段证明掩盖缺铜或重复铜。

带铜移动的写后、对账和归属重放核对 LINE 区间重数及保存回执创建清单。
完整/部分重复铜拒绝；原生拆段须由完整返回请求几何解释。旧回执仅在
返回 ID 与绑定计划逐请求顺序一一对应时重证，缺项保持恢复要求，不改旧
证据。新执行回执保留 typed creationInventory。

原生完成回执保留创建/恢复清单。旧对账回执缺清单时，仅凭同任务、请求、
dispatch 和完成文件绑定的原失败执行证据重证，不改旧回执；实际拆段区间、
保护对象和原创建祖先继续完整核对，缺任何证明即拒绝。

受控带铜移动可显式选择接触焊盘的独立过孔，按原有最多4孔完整归属、
未锁定、全层附着线和最终双面接入证明重建；未选接触孔及封装孔仍阻断。
单次最多16条准确导线，原区域、32条新增段和全部保护证明不变。

宽线旁的并联孔按孔盘与线宽铜形实际接触计入分组，不按中心线距离为零
判定。异网隔离、孔距、净空及最终原生 Connection Error 检查仍独立执行。

局部替换及补偿须证明铜区间重数，拒绝完整或部分重复铜。原生创建 ID
被后续过孔拆分时，只能凭完整返回的请求清单、无重复的实际分段覆盖、
保护对象和绑定的写后板证明恢复；不能重发原动作。归属重放沿用此证明。

已连信号网相互占道、单网最终替换形成循环时，可使用同一 `ripup_local` /
`replace_copper` 的有界联合事务。`parameters.nets` 为 2..8 个唯一实际网络，
`net` 等于首项，显式 `preserveUnselectedLines:true`；LINE/VIA 精确清单和
全部替代铜必须属于这些网，每网至少选中一条旧线并提供完整已连替代路径。
引用 `pcb-local-joint-repair-authorization/v1`，`scope:preserve-connected-nets`，
除既有完整授权字段外追加同序 `nets`；有限预算绑定整个事务而非每网复用。
先保存当前板，逐事务重证全部选中普通新增铜的完整创建归属和原生未锁定。
每网在其他网最终铜全部存在的情况下执行原有线宽、出口、净空和连通检查。
不支持地网、POUR/FILL、来源不明或已合并对象；未选铜、器件和旧孔全部保护。
执行中失败沿原补偿和未知写入对账流程，不先拆线再另行补线。

同一次同步归属重放按事务读取证据和验证一次，逐个当前源码对象仍独立核对；
缓存仅限本次调用，下一次调用重新读取，不能跨文件变化复用成功证明。
替换还须递归重证已删除前身的创建结果；缺失或失败前身不授予归属。严格审阅
可凭提交物理哈希绑定的写后整板和完整铜增量证明纳入原生合并对象，编辑入口
仍拒绝合并事务，不以审阅清单作为可删除权限。

已提交的普通局部替换归属从完整写前板、计划哈希、约束、旧对象归属及
创建/删除清单重证，再比较当前原生记录；不能只因不是新增动作而丢失归属，
也不能凭当前相同网名接管铜。漂移、合并或缺失历史继续拒绝。

原位铜返工必须在第一次删除前验证源码姿态与请求一致，使用既有坐标精度
和模 360 度角度比较；保留原始源码姿态，不因等价角度调用 setter。
loaded-source 恢复历史逐项绑定所属任务和执行的 operationId/requestHash/
finishedPath；执行返回不得覆盖这些身份，缺失、乱序或未结束策略均拒绝。

`rework-attached-placement` 的 pose 与当前器件严格相同时，可受控重建选中
附着铜和过孔；源码 setter 不执行。准入仍核对完整器件/焊盘不变、全部布局
和项目约束、保护铜不变、新铜净空/线宽/拓扑及新孔完整包络。真正移动器件
继续受未接铜检查约束；原位返工也不豁免最终严格审阅。

已完成的 loaded-source 返工若磁盘仍保留已省略的选中记录，
`reconcile --resolve --purge-loaded-source` 将每种恢复策略绑定独立派发号。
格式拒绝、源码原样保存及删除未加载 ID 必须有完成收据且现场未变，
才允许一次 contained reactivation：将原 ID 在唯一同属性宿主铜形内重新加载，
完整核对 live 源码和 API 后删除并保存。不能重派已用策略；未知结果先普通对账。
最终仍须完整普通 source/API、保护文件及拓扑证明，恢复历史进入归属重验。

冷开加载遗漏已保存的极短 LINE 时，先保留 live 源码/API/导出差异。仅当前
`reopen-routing` 保存基线可用 `rework-adopted --repair-loaded-source --request <subset>`：
请求必须选择全部 1..8 条小于 0.6mil 的遗漏未锁线及唯一同属性共线长线；
实际其余源码/API、封装导出和磁盘基线须精确匹配。投影只用于返工写前证据，
不将缺铜认定为存在。官方图元接口删除仍在的选中铜并重建正常长度局部路径；
保存后完整源码/API保护和拓扑必须通过。超时只对账，不重新派发。
新采用/附着返工统一绑定源网线宽与有限出口规则；历史事务按其留存计划重验。
若完成回执已保存且仅上述选中遗漏线仍留磁盘，保持待对账，
`reconcile --resolve --purge-loaded-source` 先证明去掉这些精确源记录后所有
普通保护/铜覆盖/拓扑均通过，再以文档源码删除记录保存；只派发一次。
后续不带该标志对账；未知或其他差异保持恢复要求。

已结算的布线中布局变更在严格审阅发现旧铜缺陷时，可通过
`rework-adopted --reopen-routing --request <file> --task <task>` 保存、确认关闭
writer，并回到待返工阶段。请求 `pcb-reopen-routing-rework/v1` 绑定当前
`observedRevision/expectedGeometryHash/expectedConstraintsSha256`、真实委托
`source/approvedBy/reason`。保留父审阅与现有预算，不能取得布线批准；后续
使用精确铜归属的有界返工，完成后执行完整 `save --adopted-routing-review`
冷开及新网表审阅，批准不允许携带 budget。普通新建铜须重新证明事务归属。

带铜源码移动若原生保存遗漏保护短线，先保留完整失败现场；不能按线短或连通数未变接受。
仅已完成保存的 `adopted-attached-placement` 可用
`reconcile --resolve --restore-protected-lines --task <task>` 受控恢复：最多8条
小于0.6mil的遗漏线，各自必须有唯一、同网同层同宽、非几何属性完全相同、
未变化且反向共线相接的长线。将长线延至原短线外端，精确恢复原铜形并保留
其他源记录、器件和拓扑。候选先完整重验，官方 API 修改后保存、读回并留完成
凭证；不降低普通新线最小长度。恢复只派发一次，未知结果使用不带该标志的
`reconcile --resolve`，不可重派。最终审阅重验原分段与恢复铜形的等价关系。

局部返工需要跨层时，在既有 `observedRevision/operationId/net/lineIds/segments` 请求中追加非空 `vias:[{net,x,y,diameterMil,holeMil}]`。v4 只允许追加1..8个新过孔，不删除或移动任何旧孔；最多16条旧线、32条新段及800mil/160000mil²边界不变，孔外径计入边界。每个新孔须真实连接两层铜，全部新铜服务已有焊盘/孔分组，原分组不得拆开。严格同一净空、线宽、孔距和最终源码/API保护证明；完成收据精确记录新孔且 removedVias 为空，未知结果先对账。省略 vias 仍为下述 v3；空数组拒绝。

采用阶段的局部线段返工使用 `rework-adopted`，请求仅含 `observedRevision/operationId/net/lineIds/segments`。v3 计划最多选择16条有归属且未锁定的既有 LINE，替换为32段以内、跨度800mil和面积160000mil²以内的直线；全部未选线、过孔、器件及其他源记录受保护。保留既有焊盘与过孔分组，可连接分组，不允许断开或新增悬空铜；适用于独立地网局部接入，但不合并地网、不替代铺铜。不能带 vias、POUR/FILL 或未解析铜。写后需源码/API、双向铜覆盖及拓扑证明。v3 与 v2 都要求匹配的完成回执；超时先 `reconcile --resolve`，没有结束回执或完整目标读回时保持恢复状态，禁止重发。

已有铜接续完成返工后，使用显式 `save --adopted-routing-review` 建立首次严格审阅。完整铜归属、无过渡豁免的布局与当前铜规则必须通过；保存并确认关闭 writer 后，独立冷开读取完整 DRC、导出新鲜原理图/PCB 网表并核对独立网表，再确认关闭、核对文件及归档。仅 Connection Error 可留待布线，其他错误均拒绝；这不是整板验收，也不授予布线批准或续预算。通过后绑定当前 reviewId，以真实委托来源和 `approvedBy: agent-under-user-delegation` 批准。普通 `layout-done` 仍要求无铜。

`revise-adopted-input` 支持 `pcb-adopted-rotation-revision/v1`：在保存且确认关闭的未批准采用阶段，用 `rotations:[{ref,beforeDeg,afterDeg,reason}]` 精确同步已受控调整的未锁定器件朝向。afterDeg 必须等于当前真实读回；旧声明、当前身份/输入/原生文件均须匹配。沿用 observedRevision、expectedGeometryHash、expectedConstraintsSha256、委托身份和 source，旧约束留证；不移动器件、不修改网络、不续预算。

附着铜返工会保持既有焊盘组及组内过孔关系。原来已连接的单焊盘至过孔支路可受控重建，不能丢失原孔或利用该规则添加单焊盘悬枝；未显式选择的过孔仍受保护。

受控附着返工生成的新导线，可由已提交事务的请求、保存完成回执、完整写前/写后源码与 API 几何重新证明归属后再次返工。原 adoption 清单不变；新结果持久保存写后源码。历史结果仅允许使用物理哈希完全一致的当前或后续事务快照，缺证据进入恢复，不把任意现有铜纳入归属。

`rework-attached-placement --task <任务> --request <JSON>` 在未批准的 `ADOPTED_REWORK`，或已保存并有效批准的 `ROUTING` 阶段执行有界单件返工：选择全部附着导线，可包含同网同层、精确端点连续的延续线，源码移动唯一器件，再按统一准入重建。仅支持同面 SMD、无封装过孔及 POUR/FILL，最多16条旧线、12条路径、32段，区域面积不超过160000 mil²且跨度不超过600 mil。可显式提供 `viaMoves:[{id,x,y}]` 移动最多4个已有、未锁定、归属可重证的独立过孔；孔径与原生属性保持，须选择全部物理相接线并重建两层连接。请求绑定当前 revision/geometryHash、归属记录、委托来源和理由；沿用现有额度。布线阶段拒绝诊断例外和显式板厚范围，移动后旧批准失效，必须 `save --routing-placement-review` 并重新批准当前 reviewId，不得带 budget。完成不等于最终冷开或 DRC 验收。超时仅通过 `reconcile --resolve` 核对绑定完成回执、完整读回和保护文件，部分写入保留恢复状态，禁止重发。

附着铜归属重验在首次严格审阅之前恢复哈希绑定的 adoption 缺陷过渡上下文，
首次严格审阅及以后不使用该过渡。普通 `connect_path/create_segment/create_via`
新建铜须同时匹配提交台账、写前几何、请求、写后证明及当前原生记录；
发生原生合并、源记录改变或缺少证据的对象不能由此获得移动归属。

已有铜的用户授权副本使用 `adopt-routed-source --task <任务> --plan <绑定证据>` 接续。需要先核对隔离、冷开关闭和独立网表。登记只进入待返工阶段；`rework-adopted --task <任务> --request <单网请求>` 需要当前任务额度及精确铜归属。请求包含版本、操作 ID、真实网络和替代段。派发结果不确定时先只读对账，核实写会话、原生文件和待结算动作。

采用返工阶段的完整网络也可做原子联合替换，请求精确包含 `net/nets/observedRevision/operationId/segments/viaIds/vias`。`nets` 为 2..8 个唯一信号网，`net` 必须等于首项；每网完整替换 LINE/ARC，`viaIds` 只列本次要移动的已有过孔，`vias` 与所选孔一一对应。未选过孔（包括同网远端孔）、其他网络铜箔、器件及铺铜均保持原身份/几何。总计最多128条旧线/弧、16个所选旧孔、128条新线和16个新孔；每网最多64条旧线/弧和8个所选孔。所有新线和孔必须在其余候选最终铜同时存在时通过共享线宽、出口、净空、孔距、连通与完整源/API读回检查，避免依次单网返工互相占道。该事务不能用于地网、POUR/FILL、来源不明铜或绕过布线审阅；写入不确定时按原回执运行 `reconcile --resolve`，禁止重发。

这里的联合事务指整组准入和统一记账，不代表原生 API 具有数据库式原子回滚。删除、创建或保存中断后可能保留部分几何，必须停止并按完成回执对账。工作流不把中间状态视为成功，也不自动重发来覆盖失败。显示层等价判断仍须先匹配计划的写前保护哈希，不能跳过源绑定。

单网请求显式包含 `vias:[]` 时启用完整网络 LINE/ARC/VIA 替换，支持分支及跨层路径。最多64条旧线/弧、8个旧孔、128条新线、8个新孔；新孔字段为 `{net,x,y,diameterMil,holeMil}`。空数组表示拆除目标网络的全部旧独立孔。所有焊盘及铜对象必须连通，全部出口、线宽、净空、封装局部板框和钻孔规则通过；禁止封装孔、铺铜、FILL和独立地网。完成收据绑定任务/操作/请求/路径，写后实际原生源与全部保护对象再次核对。超时先 `reconcile --resolve`，无完成收据或部分写入保持恢复状态，不重新派发。省略 `vias` 保持原先连续无孔路径语义。

已有铜且尚未批准的任务可用 `revise-adopted-input` 提交 `pcb-adopted-signal-neck-revision/v1`，只追加源引脚绑定的 `signalNeckExceptions:[{net,exceptions:[{pad,layer,minWidthMil,maxDistanceMil,maxLengthMil,reason}]}]`。保持信号/时钟角色和原主干宽度，不能降全局净空或伪装为电源网。请求须绑定当前 revision、geometryHash、constraints SHA256、真实委托来源，并为每网提供 `electricalEvidence:[{net,pins,maxCurrentA,basis,currentCapacity:"NOT_VERIFIED"}]`；已有例外不可覆盖。先保存并确认关闭 writer，原生文件、源契约与独立网表均须一致。新约束保留旧字节、追加审计记录并推进 revision，预算不变；实际短颈仍由动作与最终宽度检查逐段核对。电流假设不等于载流验收。

普通高引脚板优先双层试布，引脚总数不直接触发四层。改层从保留当前用户布局的独立纯布局副本开始，重新检查原生层数和批准。`analyze.currentPaths` 提示源引脚识别出的负载/采样/开关路径及缺失的线宽声明。项目可设置 `pcb.routingStyle:{forbidExposedRightAngles:true}`，候选、自定义动作、原生读回及终检统一拒绝普通裸露直角拐弯；焊盘/孔/分支接点继续单列。载流能力仍需项目电流、铜厚、温升与回路证据。

新工程以实际执行当天日期命名。跨日续跑保留内部 taskId，后续 `save --snapshot partial|failure` 与布局审阅副本会自动使用保存当天的本地日期，并记录处理时间和来源；关闭写会话确认后才建立独立副本，不在线改名或覆盖旧版本。

出口长度区分最小值和优选值：达到 `minExtensionMil` 后可转弯或换层，`maxExtensionMil` 仍用于优先长直线候选；未使用的优选尾线不作为硬预留。候选、自定义、写后读回和最终验证共享最小覆盖检查，实际已有铜箔仍完整保护，后续从实际已覆盖末端起步。旧计划缺最小长度依据时不自动缩短，地通道继续完整预留。

向外直线存在还不足以证明连接方向正确。普通信号不得从焊盘折回芯片内部，也不得绕回穿过同层原生焊盘中心凸包；内部信号换层孔同样拒绝。`OUTWARD_FANOUT_INWARD_REENTRY` 与最终 `inwardBranches` 使用同一判断。修复旧错误时先在内存验证完整逐网替换，不能保留向外悬枝而让实际连接从内部通过。电源局部颈部和显式晶振例外继续按独立约束处理。

`suggest group` 的换层形态失败后会继续有界迷宫候选（最多3次、每次500ms/30000节点），并将 `mazeAttempts` 的失败规则或预算状态写入结果。同网已有铜箔不会全部忽略；只允许声明的目标端点接入，避免反复生成原生重叠或锐角候选。共享搜索使用其他网络的最小必需出口、实际孔尺寸和一次取得的原生孔几何；结果仍走完整逐步准入。搜索耗尽为未验证，不能称为布不通。

搜索会在同一位置与铜层剔除代价更高且换层次数不少的重复状态，摘要中的 `stats.dominatedStates` 可用于检查重复开销。代价与剩余换层次数有取舍的到达状态仍分别保留；此优化不扩大原有候选、时间和节点预算。

安装方式有明确取舍且需要修改封装非铜槽线时，可用 branch --footprint-revision <JSON> --name <新taskId>。计划 schema 为 pcb-footprint-revision/v1，须绑定父任务版本和几何哈希、唯一器件/封装、原封装记录哈希、精确删除记录、真实授权来源及安装决定。首版仅支持纯布局阶段移除未锁定、未联网的封装板框/槽记录；焊盘、网络、器件姿态及其他文档必须完全保留。原工程和契约保留，新分支保存、关闭、独立冷读后登记前后封装哈希，并清除旧审阅/批准；未知写入进入恢复状态，不允许重试。该入口不证明装配、机械或制造合格。原生保存默认值差异须逐条登记精确转换，不能屏蔽任意字段。

当前工作区：`D:\Naw-PCB-work\Naw-Codex-Code`。入口为 `pcb-agent.mjs`，任务协议为 `pcb-interactive-task/v1`。

## 推荐主线：布局保存后告知用户，确认后布线

2026-11-18 功能行优化：准备好原生封装后，先以 `suggest --request <JSON>` 请求 `{"kind":"placement_rows","count":3,"maxCandidates":96}`，主动寻找功能组的横排/竖排及拥挤改善机会，不再只逐件就近落位。候选列出完整终态、前后共同基线、外廓间距和拒绝原因；预算耗尽明确未验证。先从当前网表核实自动归组，再按整组终态预演、逐件决定和读回。`suggest placement` 默认补充精确基线位置及 `soft.regularity`；自定义单件准入和原生最终检查共享功能行计算。参数 `pcb.layoutRegularity` 和边界见 WORKFLOW.md“紧凑布局与服务清单”。

手动版学习后的默认补充：同时查看 `inventory.visualGroups/visualIssues`。局部小件可跨电气服务组比较短行/短列，但空间锚点和视觉成员不代表服务归属；缺少关键端点限制的件只报机会。`actionableVisualRefs` 仍需逐项验证，不能理解为通过数量。视觉组候选报告实际信号端点距离，拒绝用明显拉长连接换取整齐。单排候选另附 `designatorLanes`，整组文字在同侧排齐；缺原生文字 BBox、两侧受阻或多排未统一规划时保持未验证。对齐、紧凑和文字计划都不能放宽本工程最小间距。`visualRows:false` 可关闭自动几何机会；不影响显式功能组。

紧凑与疏散按功能区区别处理：按键配套、串阻、普通偏置组优先规整成排；芯片引出与转弯区先保留空间。功能行候选比较逐件实际焊盘轴归齐、单行/双行和局部平移，避免混合朝向始终不变或在拥挤原中心反复试排。`intraGroupGapMil` 控制组内紧凑，`interGroupGapMil` 控制组外舒适间距，均不降低硬间距；旧 `preferredGapMil` 保留为组内别名。已齐但过散也计分。先看 inventory 的 issues、densePairs、coverage 和 unresolved，再核实真实服务归属；不要把少数显式行通过当作全板排列完成。去耦、时钟、反馈/补偿件若缺少真实端点距离依据，列待审，不为排长行移动。自动行分组有拓扑启发式成分，不能只因同属某 MCU 或共用电源/地就合并。预算耗尽保持未验证，机械、电气回路和出口为先。

单器件移动可选携带 parameters.designator，只允许单独指定已有可见位号的绝对 x/y（mil）。请求需绑定 attributeId 与完整 ATTR 记录的 expectedAttributeSha256；字体、字号、角度、内容、层、可见性保持受保护。执行器复用当前单器件事务，先读实际文字 BBox，再检查文字、器件包络和板边，保存后重新查询目标文字 BBox。文字位置变化也推进 revision、使旧审阅失效。完整 FILL 字形、阻焊开窗和制造丝印检查仍单列未验证。用法与边界见 06-docs/reports/PCB-guarded-designator-position-2026-11-13.md。

新建任务的 `prepare` 默认启用布局完成后等待用户确认的流程，阶段与写入/恢复状态分别记录：`LAYOUT` → `AWAITING_LAYOUT_REVIEW` → 用户确认后 `ROUTING`。历史任务显示 `LEGACY_UNSTAGED`，不补写历史批准，也不把历史交付改成新门禁实测。

AI执行一条命令就写入并读回一个动作，不等整板命令写完。器件落位和候选共用原生可用外廓、焊盘、板边、碰撞、机械约束等检查；原生曲线外廓使用保守外接范围，不宣称完整壳体三维检查。已连接铜箔的器件直接移动会被拒绝，`observe --ref` 返回 `reworkImpact`，列出相关网络和对象。任意“拆线→移动→自动重布”尚未开放。

布线中调整未接线器件仍使用 `move_component` 和既有位置授权。仅完整读回、全部来源已决定且无 POUR/FILL/泪滴/未知铜形时支持；目标不能带封装孔或接触旧同网铜箔，新外廓必须与所有层铜箔保持净空。候选与写后 `incremental.copperPlacement` 核对全部旧导线、独立孔、封装孔精确不变，并保留全部机械/服务/出口检查。通过不等于全板验收；移动会使旧布局审阅失效，按正常流程生成新审阅，授权预算不得扩大。

一次已提交的上述移动可用 `save --routing-placement-review` 重新复核源码事务、全部铜箔与全板布局约束，再用 `approve --stage routing` 确认新 reviewId；此确认不带 budget，沿用当前预算与截止时间。旧审阅及新移动证据均受哈希保护。这是布线中的原生读回复核，记录 `FINAL_COLD_OPEN`/`FINAL_NATIVE_DRC` 未验证，不能当纯布局冷开版或 PCB 验收。该入口暂不支持显式板厚、诊断例外和额外丝印移动，写前拒绝这些范围；多次移动需逐次完成复核。

PCB 布局优先走文档源码路径（2026-11-04 维护）：嘉立创 EDA 4.1.93 **没有 PCB Source API**；原理图才有 `sch_Source*`。本工作流对 `move_component`/`place_component` 使用 `sys_FileManager.getDocumentSource/setDocumentSource` 定点修改唯一 COMPONENT 记录及其 Designator ATTR，再保存并用 `pcb_Primitive*` 写后读回。找不到唯一记录、写前 guarded 坐标不符、`setDocumentSource` 未成功、保存失败或读回不符都拒绝；不得直接改 `.epcb2`。source 写入证据见操作结果 `sourceLayout`，不代替布线/DRC/制造验收。

布局独立设计硬规则（2026-11-11 用户指令）：主 agent 与子 agent 均不得打开、查看或分析工程师已画 PCB 的原生板、截图、坐标表或派生布局方案；不从这些板提取种子、基线或标准答案，也不能委派其他 agent 代看。只依据授权原理图、网表、器件资料、封装局部几何、本工程使用需求及本流程自身生成的当前板作决策。外部审查中的问题须在当前 AI 板上独立复核；参考板的坐标、排数和板面积不作为本工程优化目标。COMHUB 等历史经验只取来源核实、写后读回、异常对账和冷开验证的方法。

布局规划先完整登记接线端子、开关/按键、指示、传感器及安装/维护需求；缺少 connectors 声明不能被解读为无需审查。按实际用途分别判断插接、手指/工具操作、可见性、空气/光线暴露及遮挡，不能把所有外围件都当连接器或强制贴同一边。先保证电气服务关系、关键回路、真实焊盘出口、机械空间，再按功能组比较共同基线、间隔和朝向。每个移动记录为何优于当前姿态，局部整组先内存预演，原生执行仍一次一个对象。对齐比例、最近邻距离、有限路径探针及留白比例都不能证明全板布通。

`placementRegions` 分开声明软偏好和硬区域，`placementKeepouts` 声明器件预留区，字段见 [WORKFLOW.md](02-pcb-generator/WORKFLOW.md)。具体需求、区域、朝向及例外写入本工程任务输入，不能在共享实现固化工程位号/坐标。单器件建议与自定义动作共用区域检查，终验再按原生外廓核对；本流程生成的整板离线位置表也不能作为自动执行 `apply_layout` 的依据。

布局候选只是证据，不是决策：最近焊盘距离、单一评分或有限出口探针都不能证明功能组、跨区连接、回流或可布性。AI 应先根据网络与器件角色提出一次只调整一个对象的方案，再读取该对象的真实焊盘、外廓、冲突和出口；成对或成组的串阻、滤波、晶振与去耦件必须在局部虚拟板上确认整组合法，仍按一次一个动作写入。候选均合法但都明显劣于原位、或仅在不同坏点之间切换时，保持原位并明确待解决的问题，不能把“另一个候选刚好合法”当成改善。旋转候选支持任意显式角度；当前角度比较必须使用环绕角度差的绝对值，避免不同方向被误认成同位。

`prepare --visible` 可显式打开独立副本的可见官方 CLI 会话；只改变会话显示模式，不自动操控窗口。后续 resume/冷开沿用该模式。会话列出但未通过就绪检查时不会当作可操作工程，先重新探测。

去耦建议围绕被服务器件的各个实际电源引脚采样，最多 32 个锚点，返回截断信息；不把多个电源脚取平均后当成唯一位置。晶振负载跟随晶体；普通偏置、串阻等功能件是否成排成对，应从当前网络端点、器件角色和局部可用通道推导，不能按位号前缀或样板坐标写死。区域偏好与整齐程度不能代替去耦回路、时钟质量或实际布通证据。先在剩余空间逐件移动，每步读回；需要临时让位也计入几何预算，不能移动机械固定件或临时关闭检查。

2026-11-02 的 F407 布局续跑修复了冷开等价角度（270/-90、225/-135）造成的失配、启动就绪通道及原生DRC说明字段重复计数。时钟角色识别另区分物理盘与已联网引脚，未联网机械盘保留几何、不会切断负载电容服务关系。`interactive-stm32f407-relayout-20261030k` 已以两条移动命令完成C20让位和C17靠近Y11，revision 24保存、成功关闭并冷开检查，等待用户确认，尚未布线；完整范围与证据见 [本轮报告](06-docs/reports/F407布局冷开角度修复与审阅验收-2026-11-02.md)。

工程显式启用 `pcb.signalFanout` 时，逐动作准入和终验共用同一份实际原生焊盘出口计划。`suggest path` 先返回需要补齐的单段出口候选及其执行命令；实际铜箔覆盖完成后才建议后续路径。短线允许作为局部进度，但提前转弯或换层会被 `OUTWARD_FANOUT_SEQUENCE` 拒绝，侵占其他网络出口会被 `OUTWARD_FANOUT_RESERVATION` 拒绝。既有短出口存在原生合并风险时返回返工原因，不自动延长或删除。未声明此选项的工程不增加该限制，具体核心位号、长度及例外仍来自当前工程输入。焊盘净空、端点锚定和连通分析按实际铜层判断；另一面贴片不会挡本层导线，也不能作为本层连接锚点，通孔跨层参与，未知层不作为通过证据。

布局迭代期间，单件动作和普通观察默认 includeDrc:false；保留写前/写后身份、坐标、角度、保护对象、碰撞、板边及机械约束检查。动作已经保存时，不追加重复保存。需要普通进度保存时使用不带审阅标志的 save；需要独立阶段留档时使用 save --snapshot partial，它会关闭 writer，后续修改前 resume。不要每完成局部器件组就执行全板原生 DRC、冷开审阅或重复全量回归；既有 DRC 是历史证据，不能当作新布局已通过。共享实现修改后仍须完整回归。重大封装/机械改动或异常恢复按影响范围另查。

整板布局稳定、准备进入布线时，统一执行一次：

```powershell
node pcb-agent.mjs save --task <任务>.json --layout-done
```

该命令保存、关闭writer、冷开检查并保留独立版本。返回内部版本ID、当前嘉立创EDA原生工作工程路径和留档路径。AI只需告知“布局已完成并保存”，用户自行在嘉立创EDA中查看；不生成审查图片或网页，不自动操控审查窗口。`--for-review`保留为兼容别名。**默认到这里必须等用户确认；不能自行伪造确认。** 未确认时 `create_segment`、`connect_path`、`create_via`、铺铜、收尾和整板布线写入均被门禁阻断。

若用户明确委托当前工程全自动布局、审查、布线和交付，AI 完成上述保存、关闭、冷开及实际布局审查后，可依据该委托自行决定进入布线。决定必须绑定当前 `reviewId`，`approvedBy` 使用 `agent-under-user-delegation`，`source` 如实记录授权来源，不能称为用户人工确认。后续布局变化仍使批准失效，仍须重新保存和审查；不跳过硬约束、软诊断、预算或逐对象写入。这一例外只适用于明确授权的工程，单纯要求不提问不能补造布线授权。

用户指出问题后，`resume` 重开工作副本，AI逐器件调整，再次 `save --layout-done` 生成新版本。旧工程保留；位置、角度、面别或板框变化使旧确认失效。不要在审阅快照上直接改板，向AI说明修改意见，由工作副本生成下一版。

用户明确确认当前版本并要求布线后，用包含 `approved:true`、当前 `reviewId`、用户指令 `source` 的决策文件执行：

```powershell
node pcb-agent.mjs approve --task <任务>.json --stage routing --decision <用户确认>.json
```

该命令核对实际布局、输入与审阅文件SHA256，确认后才允许铜箔动作。新一阶段预算可显式放入该文件；未提供时不会自动重置旧预算。确认记录仍是流程控制，不是宿主可信身份授权。

最新真实小板：`tasks/agent/interactive-phase6-layout-review-20261028a.json`，revision 7，阶段为等待布局审阅。已保留失败工程、布局第一版和第二版；第二版原生外廓与机械检查、冷开一致性通过，尚无任何铜箔。详见 [第六阶段报告](06-docs/reports/AI交互式PCB工作流-第六阶段布局审阅与持续调整报告-2026-10-28.md)。

## 保留失败与部分工程

```powershell
node pcb-agent.mjs save --task <任务>.json --snapshot failure
node pcb-agent.mjs save --task <任务>.json --snapshot partial
```

两个入口保存后确认关闭writer，并在 `output/history/<taskId>/` 创建新版本，不覆盖旧文件。布局审阅检查失败时也会保留失败版本。仍在执行或未结算的写入不能凭空保存为成功；必须先对账，匹配已完成的部分写入凭证后使用 `--recovery-evidence` 留存现场。

## 有限的异常补偿

已连网络的有限逐网返工使用 `pcb-local-connected-repair-authorization/v1`，scope `preserve-connected-net`。声明字段、版本及原生绑定、有限完整预算与未连网络完成声明相同，但继续要求写前、写后全部焊盘连通。不能用返工断开原已连网络。

只修改其中少量导线时，可显式添加 `ripup_local.parameters.preserveUnselectedLines:true`。这一入口仍要求 connected repair 授权，且不支持 POUR/FILL；`lineIds` 只列出本次替换对象，未选同网导线作为 `protectedNetLines` 绑定原身份与几何，不计入删除预算。先在内存检查含保护导线的完整结果，仍要求整网连通、出口完整且无悬空铜箔。会发生同网共线合并的旧段必须一起选中，不能让原生合并改变保护对象。原生执行、补偿、写后检查和异常恢复均保护未选对象，出现身份或几何漂移立即停止。保持原过孔时使用空 `viaIds/vias`；选择过孔时沿用原有归属、未锁定证明和预算。

焊盘旁的独立低电流支线可按源引脚、电流依据和真实铜长声明有限颈缩，公共主干保持原宽。局部替换重验选中导线的已提交前身和当前原生记录；已验证的采用返工铜可继续追溯，原采用铜和合并铜不扩展编辑权。历史附着动作按原布局检查范围及当时约束重放，新铜仍按当前线宽、净空和连通要求检查。

未完成网络需要调整已提交走线时，`ripup_local` 可携带 `repairAuthorization:{path,sha256}`，引用独立的 `pcb-local-completion-authorization/v1` 声明（`scope:complete-unfinished-net`）。绑定字段与 `pcb-local-via-repair-authorization/v1` 相同，但用 `limits` 提供完整的 `maxRemovedLines/maxAddedLines/maxAreaMil2/maxRemovedVias/maxAddedVias`，可为未预设 localRepair 的任务声明有限范围，不扩大已有预算。必须是当前已批准布线的版本；选择该网全部导线、证明归属及原生未锁定，在内存中完成全网路径并通过出口和连通检查，再由 `replace_copper` 执行计划。未连到未连、地铜、漂移或身份不明均拒绝。用户原布局及其他网络完整保留。

单独 create_via 已结束但孔径读回不符时，undo --restore-uncertain 可仅删除执行返回的唯一新增非地过孔。要求完整写前板、执行凭证、当前对账、保存源未锁定证明，且删除该 ID 后整板严格恢复写前状态；先保存关闭并归档失败现场，再重开核对后删除。此入口不接受变化后的孔径、不放宽正常过孔验证，也不恢复带铺铜、其他对象变化或新增多孔的场景。

对唯一已结束但无法严格结算的焊盘热连接修改，可使用
`reconstruct --task <父任务>.json --plan <绑定计划>.json`。这是保留失败现场的有限重建入口：
父任务及未结算操作不变，从绑定的冻结失败版本隔离 UUID，并重新检查原生文件、器件身份、
布局、铜箔、工程约束、独立网表、关闭及冷开。历史差异继续保留，不继承批准、预算或撤回历史。
通过后只建立等待审阅的接续基线，仍须当前审阅决定和新预算；不能据此宣称热连接成功或最终验收。
任一门禁失败保持停止写入。计划字段、范围及离线证据见
[维护报告](06-docs/reports/PCB-failure-preserving-reconstruction-2026-11-12.md)。

接续任务已有地铜时，终验可显式使用哈希绑定的重建冷开基线，不补造历史铺铜动作。
仅允许该基线保持器件、焊盘、线、孔、板框、铺铜定义和规则不变后添加泪滴；
泪滴及重建后的非空铜岛仍需当前独立冷开、原生 DRC 和完整几何验收。
已有泪滴后，仅允许受控的新增地铜桥修复；终验须逐次重放其计划、写前证据和实际新增铜形，原失败记录仍保留。
改变地接入或其他铜箔不在这一有限入口范围内，旧失败及未结算状态继续保留。

默认 `undo --operation <原操作号>` 只在没有后续已提交动作时尝试完整补偿。显式 `undo --operation <原操作号> --preserve-later` 为纯新增铜箔提供有限例外：目标及后续只能为无合并、无拆分、无删除且 undoSafe 的线/孔新增，完整 prepare、写前板、请求、约束和哈希链必须连续，当前保存源必须明确证明相关 LINE/VIA 未锁定。执行器从目标写前板跳过目标，按当前必需线宽、锚点、统一 guard 和连通规则重放后续请求及实际对象；后续接触或依赖目标铜箔、已有 POUR/FILL 或复杂历史均拒绝。只额外支持唯一最新补偿已完整恢复最后一个 commit 的简单历史，不支持任意撤回链。

`--preserve-later` 派发使用独立 prepare、完成凭证及完整投影。删除后整板在原生序列化精度上必须严格等于“当前整板减去目标 ID”。未知、异常或超时先 `reconcile --resolve`；已证明执行停止且实际板严格等于完整写前板或完整目标投影时才结算，其余保持 `RECOVERY_REQUIRED`，不自动补删或重派。该标志不能与 `--restore-uncertain` 合用。实现和本次验证状态见 [孔距与历史撤回维护报告](06-docs/reports/PCB-hole-clearance-preserved-undo-2026-11-10.md)。

`undo --operation <原操作号> --restore-uncertain` 只处理最后唯一一个、执行已结束并对账为部分/未知的信号线动作。原 `create_segment` 补偿仍限定无过孔板。纯新增 `connect_path` 另允许保留既有过孔，并只删除具备请求、执行返回 ID、实际几何及保存源未锁定证明的新增线和过孔；既有对象、ID 或几何变化均拒绝。必须具备完整写前快照、完成凭证、当前对账和显式局部预算；不接管 GND、POUR/FILL、锁定对象或范围外变化。

未预设 localRepair 的纯新增路径可追加 `--recovery-limits <json>`，提供独立的 `pcb-additive-recovery-limits/v1` 删除限额声明。必须绑定 taskId、revision、operationId、requestHash、actualPhysicalHash、constraintsSha256，记录 approved、approvedBy、真实 source，scope 固定为 `delete-failed-additions-only`；limits 仅含正整数 maxRemovedLines/maxAddedLines 和正有限 maxAreaMil2。已有局部预算不能扩大。声明及 SHA-256 进入恢复证据，不改变原任务约束、批准或验收状态；其余归属、归档重开和严格恢复证明全部保留。

路径恢复采用 `pcb-additive-path-restore/v1`，删除投影与写后整板读回均须在原生序列化精度上严格等于写前板，包含既有对象 ID。恢复仍复核当前诊断板厚授权与保存层记录，失败记录和诊断范围不变。离线测试和真实恢复证据分别记录，不据此宣称任意部分写入可恢复。

执行器先保存、关闭、归档UUID隔离的失败工程，再重开并核对，按明确ID删除受影响导线并恢复原几何。补偿有自己的prepare、完成凭证和读回核对；中断或不完整时继续阻断，不能盲重发。恢复成功推进revision，原失败记为已补偿拒绝，保留全部历史。第七阶段小板已在真实EDA中复现同网平行线吸附，完成失败归档、恢复、保存和冷开核对；这只验证上述有限范围，不代表任意铜箔都能补偿。第五阶段原失败工程保持原样。

若父布局会话损坏，但已有保存关闭并冷开核对的布局版本，可以使用 `branch --task <父任务> --name <新任务ID> --from-layout <当前reviewId>` 从该冻结版本建立独立副本。入口要求仍处于等待布局确认阶段、revision不变、全部留档哈希及原生几何匹配；有未结算写入时仍然拒绝。不把损坏会话的未保存内容混入分支。

未连网络的局部让位使用独立声明 `pcb-local-topology-repair-authorization/v1` / `preserve-pad-partition`，通过 `ripup_local`、`replace_copper` 执行。声明字段与完成未连网授权一致，绑定当前批准、版本、几何、参数和有限预算；无 POUR/FILL 时可显式保护未选同网导线。真实焊盘身份及铜岛分组前后必须完全相同，不得拆开已连部分、连接其他组或留下悬空铜箔；最小向外出口、邻网预留和保护读回仍严格执行。它只整理铜箔，不是完成连接。

## 已验证样例

第七阶段四层小板 `interactive-phase7-filter-route-20261028a` 已完成单段信号连接、真实吸附异常补偿、四层GND铺铜和7个实心FILL等效泪滴。冷开原生DRC为0，独立磁盘核对40项通过，本阶段13次几何派发，结果为 `PARTIAL_VERIFIED`；差分、等长、阻抗、载流、热、机械三维、DFM仍为未运行。可执行 `node 05-tests/interactive/phase7-audit.mjs` 只读复核。下面保留各历史阶段的原始结论。

2026-10-28 新版逐命令实测已执行，当前四层副本 `interactive-phase4-filter-20261028a` 停在 `RECOVERY_REQUIRED`、revision 8：单器件候选执行、8 次已确认几何修改（含一次普通撤回）、去重和拒绝路径成立；第 9 次几何派发出现 EDA 同网近邻吸附合并，R4 请求线偏移 2.1 mil，未结算。已保存并冷开核对失败现场，禁止继续写入、分支或最终验收。它不是已完成样例。详见 [第五阶段逐命令实测报告](06-docs/reports/AI交互式PCB工作流-第五阶段逐命令实测报告-2026-10-28.md)。

`tasks/agent/interactive-phase3-filter-20261028a.json` 是最新的双层六器件小板。它从只有原理图的完整 EPRJ3 副本导入，完成两条信号网、一次有界局部替换、GND 铺铜及 11 个实心 FILL 等效泪滴；冷开原生 DRC 为 0，11/11 个适用交界通过原生铜形复算，结果仍为 `PARTIAL_VERIFIED`。另有 `interactive-phase3-filter-20261028a-replay` 独立副本验证正常收尾。前两阶段交付保留。请勿重跑已交付任务的 `prepare` 或照抄样例坐标到其他工程。

只读查看交付：

```powershell
node pcb-agent.mjs status --task tasks/agent/interactive-phase3-filter-20261028a.json
node 05-tests/interactive/phase3-audit.mjs interactive-phase3-filter-20261028a
```

`status` 复查交付文件 SHA-256、网表和约束哈希、版本及悬空操作。文件变化后旧验证失效；不会仅凭历史 `state.json` 宣称通过。

## 新建自己的工程

准备完整源 EPRJ3 文件夹、独立网表及本工程约束，复制任务 JSON 并使用新 `taskId`。路径相对任务文件解析。保持源工程只读。

新任务的 `output` 省略时采用机器配置 `workflow/config.json` 的 `outputDir`，本机为 `D:\lceda-pro\LCEDA-Pro\projects`；显式任务路径仍优先。导入会落实项目的自动或显式 2/4 层规划，再以原生读回核对。规划层数不是布线或阻抗验收结果。16/32 位文档 UUID 都必须隔离，原器件、库、封装、引脚和网络身份保留。

```powershell
node pcb-agent.mjs analyze --task tasks/agent/<新任务>.json
node pcb-agent.mjs approve --task tasks/agent/<新任务>.json --decision <范围确认>.json
node pcb-agent.mjs prepare --task tasks/agent/<新任务>.json
node pcb-agent.mjs observe --task tasks/agent/<新任务>.json
node pcb-agent.mjs suggest --task tasks/agent/<新任务>.json --request <候选请求>.json
node pcb-agent.mjs act --task tasks/agent/<新任务>.json --request <动作请求>.json
```

动作必须携带当前 `attemptId`、`observedRevision` 和唯一 `operationId`。所有坐标与距离为 mil，角度为度。候选与自定义动作共用同一套准入检查和写后读回。

减少重复上下文时，一次性 CLI 可加 `--compact` 输出无缩进 JSON；字段与结果不变，常驻命令流本身已使用紧凑 JSON。`observe --limit 12` 限制整板器件清单，`observe --ref <位号> --limit 12` 仅限制附近障碍数，仍完整返回目标焊盘。`board/components` 查询可加 `--offset 12` 或在查询 JSON 中设置 `limit/offset`，并按 `componentsNextOffset` 继续读取；`componentsTotal/componentsTruncated` 明确表示未列出的对象。分页只缩减对模型显示的行，完整原生读板、计数、发现和所有动作检查仍执行，不把一页清单当成完整碰撞证据。

## 逐步布局：候选怎么读

通用规则现由 `workflow/lib/placement-geometry.mjs` 统一提供：保守默认器件间距 40 mil、板边 12 mil，工程显式参数优先，0 不被默认值覆盖。同面贴片、穿孔跨面、旋转、底面镜像和原点偏移采用同一套外廓判断；未知外廓或板框阻止动作。整体候选、单器件建议、自定义移动与最终几何复核使用相同占位规则；项目声明的禁区、通道与其他约束仍额外检查。

坐标来源分为固定、用户偏好与算法初值；固定件先占位，算法初值不会覆盖电源脚/晶振服务目标。无网络或未知角色器件也可得到合法几何候选，返回 `electricalAssessment: "NOT_VERIFIED"`；已知角色的电气评分仍只是启发式。多个等价服务对象会列出 `serviceCandidates`，需要按本工程电路意图选择，不能凭器件顺序猜。

逐件布局时，尚未轮到的显式接口初值也可能不在指定板边或朝向。仅在无铜箔、`ai-single-object` 布局阶段，可将其他未锁定 `generated_seed` 接口逐字相同的既有位置/朝向失败保留为 `PENDING`；证据绑定完整封装、器件、焊盘及网络身份。目标接口仍须满足全部声明，未知依据、新增或改变的失败不能延期，最终保存审阅仍严格检查所有接口。

`suggest` 是「算法给参考与范围」，不是替你决定。它只有两种粒度（UR-08）：`placement`（一个器件）与 `path`（一条连接）。**没有整板一键**。

```json
{"kind":"placement","ref":"C1","count":5,"exitLengthMil":120,"probeTop":2}
```

`probeTop` 使用实际路径候选和统一规则，在虚拟板上逐段试走并核对端点拓扑。`requireReachability:true` 可将结果作为候选执行请求门槛；同时设置 `requireAllReachable:true` 时必须覆盖全部相关网络。`searchBudget:{"maxShapes":300,"maxDurationMs":500}` 是每个位置的总局部试走预算，字段与单连接候选兼容。仅出口段成功、遗漏、截断或几何不支持均为未验证；地网只单列铺铜接入空间，最终连接仍须原生铺铜、DRC 和冷开证明。AI 作者模式保留全部工程硬约束和软诊断。

2026-11-04 的维护实现及独立验证状态见 [本轮修复报告](06-docs/reports/AI交互式PCB工作流修复与F407接续-2026-11-04.md)。

返回里有一条信息必须先看：`target.role`。角色由**真实网络关系**判定，不靠位号——去耦件要求「一端接地 + 一端接电源轨且该轨连到多脚器件」，判不出来会给 `UNKNOWN` 和 `unknownReason`，不会猜。

每个候选把「能不能放」和「哪个更值得放」分开给你：

| 字段 | 含义 |
| --- | --- |
| `hardChecks` / `hardStatus` | 准入检查结果；候选能出现在结果里就说明都过了 |
| `soft.connectionDistanceMil` | 同网最近焊盘距离之和（越小越省线） |
| `soft.anchorDistanceMil` | 到角色锚点的距离；去耦件锚的是**被服务 IC 的电源脚**，不是全板重心 |
| `soft.exitClearRatio` / `exits.blockers` | 引脚朝外有多少比例没被挡住、被谁挡（UR-19「放得下不等于布得通」） |
| `notes` | 取舍说明，例如「连接距离最短，但 3/8 个出口被 U1 遮挡」 |

`weights` 会随结果一起返回并附「未经工程基准调校」声明——它是启发式初值，不是工程门槛。

先看 `notes` 和 `exits`，再决定要不要为了出口放弃几十 mil 距离。出口仅是器件焊盘遮挡的几何代理，不覆盖全部铜箔、真实通道宽度和参考平面。

候选现在自带 `actionRequestFile`、完整请求及 `executeCommand`，可直接执行并追加 `--reason "取舍依据"`。不再需要手抄坐标。多段连接另给 `firstSegment.executeCommand`：只写第一段，成功后使用新的 revision 和 geometryHash 决定下一条线。候选不会自动执行；自定义坐标和候选走同一套检查。

## 一条命令执行一条线

`create_segment` 的 `anchorMode` 可为 `both`（默认）、`start` 或 `end`。至少一端必须接已存在的同网焊盘、导线或过孔；悬空的另一端会留下端点连通待检项。每个请求带当前版本、几何哈希、独立操作号及 `unit:"mil"`，通过 `node pcb-agent.mjs act --task <任务>.json --request <动作>.json --reason "本步依据"` 执行。单段成功只证明这一条线读回成立，不证明整网已经连通。

若原生将共线导线合并，执行器会验证原铜和请求路径的完整覆盖，不凭线段数或连通性通过。原生也可能在同网交叉点把请求线拆成多段（2026-10-30 PE4 实测，EDA 同时拆开了被穿过的同网旧斜线）：只有同网同层、不窄于请求、首尾无缺口的共线铜箔并集完整覆盖请求，且既有铜箔完整保留、没有范围外铜箔时才通过，并在读回里标记 `splitByNative`；这种动作同样不可简单撤回。缺口、变窄或丢失旧铜仍判不确定并要求对账。发生吸附偏移则阻断；当前还没有针对任意吸附合并的自动补偿。`undo` 只对能完整恢复写前状态的已提交动作开放，不能删除合并后的新 ID 来冒充撤回。

## 运行预算

范围确认文件可带 `budget.maxGeometryActions` 与绝对 UTC `budget.deadline`，可附 `maxDurationMs`。执行器在原生派发前核对，以 `geometry-dispatch` 日志计数；失败或不确定的原生写入同样消耗次数，拒绝和去重不消耗。撤回也计数。预算耗尽只允许保存、观察和对账，不开启新几何动作。预算是流程约束，不是宿主权限隔离。

## 整板大范围动作（非主线）

`plan_layout`、`apply_layout`、`plan_route`、`apply_route` 存在但**不在首版动作表内**：

- 需求 UR-26 明确禁止「悄悄退回一次整板全自动重跑」，产品目的是让 AI 能干预算法，不是把决策交回给算法。
- 实施计划 §2 要求 hybrid route「不直接当局部布线黑盒」、精确原生铜箔适配「优先官方 API」「不向模型开放文件补丁」。
- 它们的 `act` 返回会带 `scope`（`largeScope`、`beyondBaseline`、`deliveryMainline:false`），`apply_route` 另带 `riskLevel:"HIGH"`。
- 实测状态：F407 上 `plan_route` 4 次尝试全部 `NO_ACCEPTABLE_ROUTE`，`apply_route` **从未真实执行**。

把它们当诊断与兜底手段，不要当常规路径，也不要据此声称整板能力已完成。

## GND 铺铜

先完成普通信号连接和需要的局部替换，再规划地铜，最后做泪滴。初次地铜计划接受实际两层或四层、单一闭合简单正交板框和显式单一地网，且没有既有 POUR、FILL、地孔或普通地线。板框可含凹口，内缩后必须仍为单一简单环；斜边、曲线、多环及内缩塌陷、分裂或自交均停止。两层及四层小板的历史分项证据见上文，不代表新工程、凹形板或本次实现改动已经完成原生验证。多独立地网和既有铺铜后的任意局部重布仍拒绝。

`pcb.groundPour` 必须显式提供 `net`、`layers`（两层 `[1,2]` 或实际四层 `[1,2,15,16]`）、`insetMil`、`viaDiameterMil`、`viaHoleMil`、`accessWidthMil`、`minExtensionMil`、`maxExtensionMil`、`stepMil`。数值应来自当前工程；样例仅用于机制回归。

通过 `act` 提交以下两个动作，使用当前版本和新操作号：

```json
{"action":"plan_ground","parameters":{"net":"GND","unit":"mil"}}
```

将返回的 `planHash` 用于执行：

```json
{"action":"apply_pours","parameters":{"planHash":"<返回的64位哈希>","unit":"mil"}}
```

以上仅展示动作字段，完整请求还需 schema、taskId、attemptId、operationId、observedRevision。`plan_ground` 只保存版本绑定的规划，不创建铜箔、不推进 revision；`apply_pours` 核对计划、创建地孔、按计划层创建实心 POUR、原生重建并读回。地盘接入通道只预留空间，不写普通 GND LINE。

封装内的 Board Outline 也参与地孔、接入通道和铺铜边界检查。当前只支持将其保守扩展范围从单一简单正交铺铜轮廓中扣除，形成边缘凹口；形成孔洞、分离区域或无法绑定当前原生封装时拒绝规划。该避让不证明原生重建后的地网连通，仍须原生 DRC 和冷开读回。

计划中的 `accessLines` 保留为通道几何字段，`accessMode:"reservation-only"` 明确其非铜箔语义；旧计划没有该标记时必须重新规划，不改写历史收据。初次铺铜和接入修复均须取得各层重建结束凭证，写后检查零普通地线、原有信号铜及保护对象不变、新增地孔一一匹配。

已有地铜时，仅开放绑定当前版本和明确焊盘范围的 `plan_ground.parameters.repairOnly:true`（同时提供 `net`、`padKeys`），再以 `repair_ground_access.parameters.planHash` 执行。它只增加合法地孔并重建既有铺铜，保护原来的信号铜、器件和铺铜边界。无合法通道或孔位时停止；`RESERVED_NOT_CONNECTED` 和“每盘有孔”均不能证明地网连通。

新增地铜桥使用同一规划/执行入口，`repairOnly:true` 配合 `bridges:[{fromId,toId,layerId,widthMil}]`，不可混用 `padKeys` 或预留刷新。每次最多 16 对当前同网焊盘/过孔中心，单桥 1..500 mil，宽度须满足显式信号最小值并不超过地接入宽度。规划按实际铜形、既有 FILL、板框和封装边界检查量化凸多边形；仅新增 FILL 并重建 POUR，不改器件、线、孔、已有 FILL 或铺铜定义。计划写前重算，实际读回逐形匹配，终验重放完整修复证据并重新检查泪滴和冷开 DRC；规划通过不表示连通。

普通任务已有地铜且需要新增显式地孔时，可用 `repairOnly:true` 与 `viaAccess:[{key,fromId,x,y,layerId,widthMil}]`：fromId 是当前唯一同层 SMD 地盘原生 ID，key 为唯一 ASCII 标识，坐标为 mil。每次 1..8 个孔位，可同时附加既有端点 bridges，合计最多 16 个 FILL；不能混用 padKeys 或 reservationRefresh。尺寸沿用 groundPour，完整原生孔距、铜箔、出口、落铜范围及保护对象检查全部执行；不会启用已关闭的自动 groundAccess。计划返回 `anchored-ground-via-fill`，再用 repair_ground_access 的 planHash 执行。已有修复和新增孔都必须保存完整写前/写后及重建凭证，最终冷开独立重放；重建副本任务暂不支持新增地孔。详见 [显式接地修复记录](06-docs/reports/PCB-explicit-ground-via-fill-2026-11-16.md)。

桥及 viaAccess 都可选 `path:[[x,y],...]` 绕开直连障碍：2..9点、端点绑定真实中心、总长1..500mil、每段至少0.6mil，仅正交/45度、不反向且不自交。每段生成一个独立检查的凸 FILL，整次实际 FILL 仍不得超过16个，孔位仍完整检查。逐段检查出口、真实铜形与边界，读回与历史重放不得缺段；未声明 path 保留原直桥。候选在离线有限搜索中产生，不能绕过统一准入。

viaAccess 另可显式声明 diameterMil/holeMil。外径不超过 groundPour，孔径不变，单边环宽至少3mil；仍按当前原生尺寸、孔距、铜形、出口与落铜检查。省略时沿用原尺寸，实际读回和历史逐项绑定；不得据此宣称载流或制造合格。

显式 viaAccess 或 bridges 的 path 可附 `continuous:true`，将完整折线路径作为一个连续 FILL 写入，转角采用斜切外角；原生 FILL 间交叠不能代替已验证的连接。整形真实净空、各段出口、板边和完整读回仍检查，短转角、自交或重叠路径拒绝。此模式需要当前原生源码和出口绑定，并在写前、写后及历史重放核对。默认分段模式和旧证据重放保持原样，最终仍以冷开 DRC 判断地连接。

普通任务的上述接地修复完成后可继续 `finish_copper`。规划先重放修复历史以证明全部既有 FILL 的归属，将它们保留为真实净空障碍和保护对象，再生成所需泪滴；不能接管任意既有 FILL。写后逐项保留原 FILL、核对新增泪滴及重建凭证，最终冷开重新重放完整修复和收尾链。历史归属检查不证明 GND 连通，重建副本暂不开放带既有 FILL 的收尾。

尚无地铜时，默认 `plan_ground` 继续拒绝被当前铜箔阻挡的旧预留。显式 `reservationRefresh:{originalSignature,padKeys}` 可仅刷新全部已阻挡且尚未写入的预留；padKeys 必须精确匹配当前铜箔冲突，不能夹带合法预留，结构、身份、来源或签名错误不在范围内。请求须有当前 expectedGeometryHash 及已批准审阅；计划保留原缓存，记录原签名、新签名、精确范围和 reviewId，绑定当前版本、实际铜箔与约束，并在执行前从原缓存确定性重算。其余预留及全部实际铜箔保留；搜索无解时拒绝，不改线宽、孔径或工程约束。

```powershell
node pcb-agent.mjs finalize --task tasks/agent/<新任务>.json
node pcb-agent.mjs status --task tasks/agent/<新任务>.json
```

只有实际填充、全部计划地盘、关闭 writer 后冷开的一致性及原生 DRC 都满足时，`GROUND_POUR_CONNECTIVITY` 才为 `PASS`。这项使用绑定的原生 DRC 证明连通，尚无独立铺铜连通求解器。

采用副本完成普通 `save` 后，只要当前修订已保存、无待处理写入、阶段仍为
`ADOPTED_REWORK` 且没有审阅或批准，`READY/ACTIVE/PARTIAL_SAVED` 均可进入
`save --adopted-routing-review`。无需为改变状态而制造一次铜箔返工。该入口仍
重新核对采用归属、实际几何、完整网表、关闭后的冷开、原生 DRC 和文件哈希；
不会由保存状态本身取得布线批准。

## 部分保存与完整 PCB 验收

`finalize --target partial` 是默认行为，保留部分工程保存语义；冷开读回一致可以得到 `PARTIAL_VERIFIED`，未连网络和未运行项仍逐项保留。历史部分收据不会自动升级。

明确请求完整 PCB 验收时运行：

```powershell
node pcb-agent.mjs finalize --task tasks/agent/<新任务>.json --target pcb
node pcb-agent.mjs status --task tasks/agent/<新任务>.json
```

共享完成评估器要求当前 revision 的 writer 和冷开会话均确认关闭、冷开对象一致、独立网表与器件身份通过、原生 DRC 为零、实际端点全连通、必需铜箔质量通过，以及声明的全部项目硬约束通过。当前布局审阅和布线批准必须仍绑定输入与审阅版本；诊断例外、未结算写入、过期批准和缺失证据阻止通过。只有适用必需项全部通过才返回 `PCB_VERIFIED`；不足时返回 `NOT_VERIFIED`、`completion.blockers` 和非零退出码，仍保留本次实际保存与失败证据。

差分与等长按当前工程声明验收；未声明标为不适用，已声明缺参数、实际测量或验证器时阻断。原生名义板厚不代替成品实测厚度或制造叠层验收。未声明的阻抗、载流、热、三维机械和制造检查仍单列范围，完整 PCB 状态不授予投产批准。

`check`、`status` 和制造前置检查复用当前完成评估结果。已关闭的 PCB 目标可用哈希绑定的冷开证据进行离线复验，明确标出证据来源，不伪称重新读取 EDA；`status` 严格核对原生文件集合、每个文件的大小和 SHA-256、输入及当前验证器，新增/删除/修改文件均使旧证明失效。`manufacture` 保留独立的导出门禁，不会因部分收据改名而开放制造。实现和 COMHUB 阻断见 [完成评估维护报告](06-docs/reports/PCB-interactive-completion-2026-11-06.md)。

## 有界局部替换

在 `pcb.localRepair` 显式设置 `maxRemovedLines`、`maxAddedLines`、`maxAreaMil2`。先 observe 取得当前信号网的全部导线 ID，再通过 `act` 提交 `ripup_local`。参数为 `net`、`lineIds`、矩形边界 `x0/y0/x1/y1`、替代 `segments`、`widthMil`、`unit:"mil"`；段字段与 `connect_path` 相同。

`ripup_local` 只规划。要求单一信号网的全部导线均在区域内、有已提交的新建归属记录、没有锁定导线，且当前全部焊盘已连通。可选 `viaIds` 明确选择同网过孔，`vias` 指定替代过孔（`x/y/diameterMil/holeMil`）；使用任一过孔能力须同时声明非负整数 `maxRemovedVias`、`maxAddedVias` 预算，并保存及核对原生文件，证明所有拆除对象当前未锁定。未选过孔与后续其他网络动作保持对象身份和几何。替代路径必须保持全部焊盘连接，不得留下悬空铜段或过孔；过孔还须通过当前原生孔距规则和绑定的源孔几何检查。不接管既有 POUR/FILL，不移动已布线器件。

已审阅任务未声明过孔限额时，`ripup_local.parameters.repairAuthorization` 可引用 `{path,sha256}`，只为这一版完整替换参数增加成对过孔限额，不改变已绑定的任务输入、线数或区域限额。文件 schema 为 `pcb-local-via-repair-authorization/v1`、scope 为 `local-via-repair`，必须记录 `approved:true`、`approvedBy`（`user` 或 `agent-under-user-delegation`）、真实 `source/userInstruction/at`；委托审批另含 `delegationSource`。文件精确绑定 `taskId/revision/geometryHash/constraintsSha256/reviewId/net/lineIds/viaIds`、`parametersSha256`（通过 `localRepairParametersHash()` 计算，排除授权引用自身）及 `viaLimits:{maxRemovedVias,maxAddedVias}`，两项为 0..128 的整数。规划与执行前均重读并核验文件哈希、当前批准、版本及完整参数；完整授权证明和实际限额进入 `planHash`。授权不替代归属、未锁定、连通、孔距、净空、封装板框或写后保护对象读回检查。

将返回的哈希通过新操作号提交：

```json
{"action":"replace_copper","parameters":{"planHash":"<局部计划64位哈希>","unit":"mil"}}
```

已有单地网且每个铜层唯一、实心、非空的 POUR 时，可在无 FILL 的条件下执行局部替换。计划绑定完整原生 POUR 定义，并从唯一已提交的 apply_pours 计划及写前证据恢复实际地接入预留；缺少来源、后续地接入修复或真实布局变化均拒绝。API 数组顺序变化按完整布局字段排序后核对，不省略字段或放宽坐标精度。成功或补偿都须确认重建地铜、独立核对原生定义；原地连通结论失效，须重新冷开。

写入失败会尝试恢复原导线和选中过孔几何，恢复后 ID 可能变化。只有实际读回确认原几何与其他对象完整，才返回 `REJECTED` 并给出 `rollbackVerified:true`，revision 不变。读回按完整铜箔覆盖核对，允许原生拆分或合并共线段，不能用相同条数代替实际几何证明。旧计划因 ID 绑定变化失效，须重新 observe 和规划。补偿不完整或调用结果未知时保持 `RECOVERY_REQUIRED`。成功替换暂不支持通用 `undo`。

## 泪滴收尾

在 `pcb.finishing` 显式设置 `teardrops:true` 和整数 `maxFills`。普通信号与 GND 铺铜完成后，通过 `act` 提交：

```json
{"action":"finish_copper","parameters":{"unit":"mil"}}
```

执行器保存并解析当前原生 PCB，从实际焊盘和走线生成全部适用交界的泪滴候选，按原生 0.0001 mil 精度量化后重新验证覆盖与净空，再创建实心 FILL、重建地铜、读回并独立解析磁盘铜形。不能生成完整覆盖或超过预算时，写前拒绝。默认 `maxFills` 为 1..512；明确授权完成收尾时，可用 `parameters.finishAuthorization:{path,sha256}` 引用 `pcb-finish-authorization/v1` 文件，`scope` 为 `exact-finish-candidates`，精确绑定当前 taskId、revision、geometryHash、constraintsSha256、reviewId、nativeSha256 和 candidateSha256。完整量化候选用 `finishCandidateHash()` 摘要；`maxFills` 必须恰好等于该集合数量、大于任务原限额且不超过 4096。文件须记录批准、真实来源、用户指令、时间及委托来源，规划与 prepare 前都重新校验；原任务输入、全部几何和净空门禁不变。

这项使用实心 FILL 等效泪滴，原生参数线宽固定为 0.2 mil；几何净空另预留 0.1001 mil。现有任意 FILL、额外板框或切口、网络/区域净空覆盖规则不在首版接管范围。完成后暂不开放铜箔增量编辑。随后 `finalize` 才能确认冷开后的 `TEARDROP` 分项；重复原操作号只去重，不重复创建 FILL。

## 受控制造文件导出

```powershell
node pcb-agent.mjs manufacture --task tasks/agent/<任务>.json
node pcb-agent.mjs status --task tasks/agent/<任务>.json
```

`manufacture` 要求当前 revision 的 `finalize` 已完成冷开核对并确认验收会话关闭，独立网表、器件身份、项目约束及实际布线检查通过，原生 DRC 为零、没有未连网络、没有未结算动作或未验证的冷开检查。输入与原生工程文件集合及 SHA-256 必须仍匹配；入口还会重新执行必需铜箔质量检查，地网须有当前冷开连通证据。缺少这些前提时不打开 EDA。

通过前提后，命令经官方 CLI 打开独立工程中明确绑定的 PCB，在全新 `exports/manufacture-<revision>-<时间>-<随机值>` 目录导出 `gerber.zip`、`bom.csv`、`pnp.csv`、`pcb-netlist.net`，导出前后复核实际几何，确认会话关闭后才记录工程哈希。此命令不修改布局或铜箔，不更新几何 revision，不覆盖旧导出。异常会保留证据；关闭不能确认时进入 `RECOVERY_REQUIRED`。

文件核对包括 ZIP 完整性、明确的两层/四层铜层及占用、单一闭合简单直线板框（包括凹口）、圆通孔和已绑定源几何的直线长圆槽、BOM 位号/数量/封装/物料字段、PnP 坐标/装配面/角度及 PCB 网表。板框从全部 Gerber 绘制边重建唯一闭环，允许共线边拆分/合并，拒绝额外、开放或重叠边。槽孔支持明确绝对坐标的 G85 或工具下刀/抬刀包围的 XNC 直线槽，逐孔核对两端、槽宽、总长、方向和源记录/导出文件的金属化声明；未知长度、方向或镀铜不能用中心圆孔代替。

PnP 支持明确且统一的 mm/mil 单位，当前只独立支持器件原点与焊盘外廓中心重合的装配中心，采用原生 PCB 绝对坐标；不推断导出原点平移、额外底面镜像或偏置装配中心。独立 HOLE、多边形焊盘孔心、非零焊盘角度与孔偏移组合、曲线槽孔、弧形/多环板框及未知导出格式保持 `NOT_VERIFIED`。格式不支持时不得把非空文件当作通过。

`MANUFACTURING_FILES_VERIFIED` 仅表示所列文件检查通过，`productionReady` 保持 `false`。完整 Gerber 铜箔等价、实际孔金属化/加工补偿与叠层、板厂 DFM 及原 `finalize.notRun` 项继续列在 `pendingChecks`；声明一致不证明板厂已完成相应加工，不将该状态改写为 `PCB_VERIFIED` 或可直接投产。`status.manufacturing` 会重新核对证据、工程和导出文件哈希；文件改变后旧验证失效。维护实现和验证范围见 [制造导出维护报告](06-docs/reports/PCB-interactive-manufacturing-2026-11-04.md)。

## 超时与恢复

已有铜单网返工在派发前核对目标 PCB 已加载且器件可读、完整板读回、
工程内临时参数的 SHA-256，以及回执目录的原生写入和主流程读回。
预检只读 PCB，不消耗几何动作；未通过不派发几何。旧会话只有项目标识的
就绪证明须重新检查，不能把 sessionId 或 PCB UUID 当成对象已可读。

参数证据永久保存在任务目录，工程内派发副本只在匹配
taskId/operationId/requestHash/finishedPath 的 finished 回执确认后清理。
调用超时、断线、部分写入或回执缺失时保留副本和失败证据，禁止重派或
按过期时间清理；只读预检结果未知时也保留参数并阻止下次派发。
未执行结算必须有明确的 before-write 完成回执、完整 API/原生源码和保护
文件证明；仅凭 Missing args 文字或线路数量相同不能解除恢复状态。

已提交的独立过孔尚未保存，后续新增路径失败且冷开精确回到最后保存点时，
可显式使用 `reconcile --resolve --settle-saved-checkpoint --request <JSON>`。
首版仅结算 1..8 个同一非地网络、无合并的连续独立孔提交，随后唯一已结束的
`connect_path`；所有原请求、完成回执、相邻完整板和保存文件必须严格绑定。
也支持零丢失孔、失败路径未落盘的情况：保存版本必须等于最近提交，原保存
文件字节和哈希不变，整板原生精度一致，只允许机器浮点表示差异（最多四倍
Number.EPSILON 相对量级）；真实坐标、属性或身份变化拒绝。
请求 schema 为 `pcb-saved-checkpoint-recovery/v1`，scope 固定
`settle-lost-unsaved-vias-only`，提供 `approved/approvedBy/source` 和当前
`taskId/revision/operationId/requestHash/actualPhysicalHash/checkpointRevision/constraintsSha256/planHash`。
必须先确认关闭 writer；入口只读冷开、核对保存文件并归档失败版本，不派发
几何、不改旧回执。成功追加结算记录并推进 revision，保留未落盘孔的失败历史
和原批准/预算；正常入口另用新操作号重新规划。不能据此称为布线完成。

CLI 超时不代表 EDA 取消了修改。不要重发，也不要删锁或编辑 `.epcb2`。

```powershell
node pcb-agent.mjs reconcile --task tasks/agent/<任务>.json
node pcb-agent.mjs resume --task tasks/agent/<任务>.json
node pcb-agent.mjs reconcile --task tasks/agent/<任务>.json --resolve
```

`reconcile` 默认只读；会话丢失时用 `resume` 重开。`resume` 不清除未结算操作。`reconcile --resolve` 根据写前快照、EDA 端完成凭证与实际对象，结算为已执行或未执行，不重新发出修改。运行中、部分写入或未知结果继续阻断写入、分支和最终验收。

独立过孔尺寸使用文档源身份与异步图元 `reset()` 精确读回，避免批量接口对半径舍入导致的直径误差；缺少完整身份或精确读回失败时保留阻断，不扩大容差。封装内过孔仍按原有源绑定核对。

旧读回版本建立的纯布局，在新观察器增加叠层等事实后可能出现基线哈希不符。仅对 `branch --from-layout` 新建、尚无几何派发且输入与来源审阅完整的隔离分支，可显式运行 `reconcile --refresh-layout-baseline`。入口逐字节核对 UUID 隔离后的全部工程文件，关闭 writer，确认文件未变，再冷开核对完整原生器件、焊盘身份和新增事实并关闭。成功后 revision 前进、旧请求失效，保留来源审阅，阶段仍为 `LAYOUT`，旧布局确认不延续；先 `resume`，最终重新 `save --layout-done`。任何外部修改、未结算写入、已有派发或不一致均拒绝；该入口不派发几何，不保存修改，不延长预算，也不批准布线。

已确认执行结束、但只完成部分写入时，可运行 `save --recovery-evidence --task <任务>` 保存原生失败现场。该入口必须匹配已记录的部分写入对账和实际板哈希，仍保留 `RECOVERY_REQUIRED`，不推进 revision，也不清除原操作。仅关闭会话不能当成残留已保存的证据。

`branch` 先保存并确认关闭父写会话，再复制原生工程并隔离文档 UUID；未结算任务不能通过分支变成 READY。旧的完成收据也不能作为新分支的验证结果。

## 交付边界

有界多层搜索的过孔候选与最终 `checkVia` 共用保守焊盘多边形距离；圆形焊盘
的外接角区也会排除过孔。普通线段仍按各自实际铜形检查，不因搜索成功
跳过最终全路径、孔距或原生读回。

### 布线规范与耗时（2026-10-30 维护）

可选常驻官方通道：`node pcb-agent-session.mjs --task <任务.json>`。启动后逐行发送单独命令，等待每条返回再决定下一步。例如：

```json
{"schema":"pcb-interactive-command/v1","commandId":"observe-1","command":"observe","options":{"net":"SIGNAL_A"}}
{"schema":"pcb-interactive-command/v1","commandId":"act-1","command":"act","request":"动作.json"}
```

该入口复用官方 MCP 进程和原处理器，单条 act 的动作、revision、operationId 与规则要求不变。不是自动连跑整板。超时仍先 reconcile，不自动切换传输重发；EOF 关闭传输，工程写会话仍须用 save/finalize/会话关闭流程处理。

单连接 suggest 可带 `searchBudget:{"maxShapes":300,"maxDurationMs":500}`（1..2000 种、10..5000ms）。失败形态在相同实际状态/请求下可复用解释；改变状态、折点、预算或实现后重新计算。成功候选不复用旧动作，耗尽不代表无解。

### 两次停顿：AI 逐命令布线（2026-11-02 维护）

整个工程只在两处停下问用户：布局保存待审阅时（`save --layout-done`，同时请用户给出布线预算），以及布线结束时。两次之间不再询问用户，但每个器件、每条连接仍由 AI 读取候选后自行决定并写一条命令：单段用 `create_segment`，多段用一条 `connect_path`，需要换层时先用 `suggest group` 预演，再逐步执行。候选和预演只是参考，取舍写在 `--reason` 里。

`route` 命令把选择交给脚本，与旧的整板工作流性质相同，只用作诊断和对照，不是主线：

```powershell
node pcb-agent.mjs route --task tasks/agent/<任务>.json [--max-actions N] [--max-passes 3] [--save-every 120] [--batch-size 4]
```

`route` 的顺序是：先补齐工程出口，再把未连通网拆成连接，按空间分批做同模块预演，然后逐对象执行，最后在信号全部连通时执行声明的地铜和泪滴，并 `finalize`。每个对象仍是一条独立的 `act` 请求，版本、几何哈希、准入、预算和写后读回都不变。

- 普通准入拒绝：跳过该候选，在下一轮按新板重试。
- 连续拒绝超过上限、到达动作上限、预算到期：保存并冷开验收部分成果。
- 写入不确定、读回不符、会话丢失、版本漂移：立即停止，不做验收，先 `reconcile`。这类情况属于「别的问题」，是允许的额外停顿。

结果写入任务 `evidence/auto-route-*.json`，包含各阶段耗时（执行、规划、读板）、未完成连接及原因。时钟、阻抗、载流和回流路径仍为 NOT_VERIFIED，需在布线审阅时由用户判断。

### AI 逐连接选择：候选清单与平面层（2026-11-02 维护）

`suggest {"kind":"connections","limit":20,"offset":0,"layerChanges":[2,16]}` 只读一次板，列出剩余连接各自的单层候选和指定层的换层候选（可用 `nets` 限定网络）。清单不含执行请求：AI 选定后，单层用 `suggest path` 取得版本绑定的动作，换层用单连接 `suggest group`（`connections` 允许 1..8 条）加 `layerChange`，再用 `plan_step` 逐步执行。

约束可声明 `pcb.planeLayers`（如 `[15]`），把该层保留为整层平面：新走线被 `PLANE_LAYER_RESERVED` 拒绝，换层候选不使用该层，过孔贯穿不受限。已有铜箔不会自动删除，铺铜时需要绕开。

分支可用 `branch --routing-params <参数.json>` 增加 `groundPour`、`finishing`、`planeLayers`。这几项只影响布线阶段，延续布局确认时不视为布局变化；器件、焊盘、板框和层数仍按原生几何逐项比对。

### 同模块多网预演（2026-11-02 维护）

单条合法不等于整组合理：先写入的一条时钟线可能挡住相邻时钟线。同一模块的 2..8 条连接先用 `group` 一起预演，再逐条执行：

```json
{"kind":"group","connections":[
  {"net":"RCC_OSC_IN","from":{"ref":"U4","padNumber":"23"},"to":{"ref":"Y1","padNumber":"1"},"layerChange":{"layerId":2}},
  {"net":"RCC_OSC_OUT","from":{"ref":"U4","padNumber":"24"},"to":{"ref":"Y1","padNumber":"3"},"layerChange":{"layerId":2}}],
 "viaPenaltyMil":100,"searchBudget":{"maxCombinations":2000,"maxDurationMs":3000}}
```

位号和焊盘号仅为示例，必须取自当前工程。每条连接先生成单层候选；声明 `layerChange` 时另生成「两端原层短引出 + 两个过孔 + 指定层中段」的有界换层候选，只用实测铜层。组合在同一块虚拟板上用与执行器相同的 `checkSegment`/`checkVia` 逐步检查，按「铜长 + 过孔折算」选总代价最小的共存方案。返回同时给出 `greedy`（各取最短会被谁挡住）和 `individual`（各连接的候选数及单层失败原因）。缺少工程出口时返回 `OUTWARD_FANOUT_PREREQUISITE`，先用 `suggest path` 补齐出口。

完整方案保存为任务目录下哈希绑定的计划文件，返回 `nextAction`，只含第一步一个对象。执行成功后发 `{"kind":"plan_step","plan":"<planFile>"}`：按实际板找第一条尚未写入的步骤（原生拆分的导线按覆盖判断），并在当前板上重新检查全部剩余步骤；乱序返回 `PLAN_OUT_OF_ORDER`，剩余步骤失效返回 `PLAN_NO_LONGER_LEGAL`，需要重新预演。预演和计划都不写 PCB，预算照常按实际派发计数。代价权重是未调校的启发式，预演通过不代表时钟、阻抗或回流路径合格。

局部修复预算不应修改旧任务。可用 `branch --name <新任务> --repair-limits <预算.json>` 建独立副本及约束，仅允许增加 localRepair 的删除条数、新增条数、成对过孔预算和区域预算。`maxRemovedVias` 与 `maxAddedVias` 可同时省略，或同时声明 0 至 128 的整数。原已确认布局不变且用户明确授权修复时，`approve --stage routing --carry-layout --decision <新确认记录>` 会独立比较原生布局后延续确认；任何几何或其他约束变化都拒绝，仍需重新审阅。

`create_segment`、候选、自定义路径共用方向/锐角/板边准入。沿用 R2 的水平、垂直、45 度方向（坐标容差 0.05mil），裸露节点不允许小于 89.95 度的锐角；线中部的同网分支和交点也检查。线宽和过孔外径全部计入板边距离，泪滴检查完整多边形。板内判定支持可信单一闭合简单直线板框及其凹口和斜边；曲线、多环、开放或自交板框拒绝，不能仅看外接框通过。地铜内缩另限正交板框，并拒绝内缩塌陷、分裂或自交。离线通过不代表凹形板已完成原生验收。历史违规由 `check`/`finalize` 和磁盘审计明确列出，不自动删改旧铜箔。

只读磁盘审计（不启动 EDA，不改旧收据）：

```powershell
node 02-pcb-generator/scripts/audit-routing.mjs --pcb <PCB1.epcb2> --constraints <当前工程约束.json> --output <新的检查报告.json>
```

出口计划的派生缓存绑定实际布局/封装/板框/层数、当前工程及规划实现。首次命中前必须有保存后的原生绑定；布局或规则变化即失效，铜箔覆盖每步重新计算。缓存命中可省掉重复保存、磁盘解析和重算，不省略 EDA 写前/写后读回，也不把缓存当连通证明。动作返回 `timing`，独立耗时记录在任务 evidence 的 `timing-*.json`。本轮只有离线基准，真机耗时需下一次独立运行核对。

维护前的历史收据没有本次 `ROUTING_GEOMETRY` 检查，不将其自动升级。新读取的板框数量、闭合性及焊盘盘形会进入新的实际事实；旧证据与失败工程保留，需要新观察/验收后才可报告当前规范结论。

收据为 `runtime/interactive/<taskId>/receipt.json`，逐项列出 verified、notRun、notVerified、sourceFindings、pendingChecks 和 verificationScope。差分、等长、阻抗、载流、热、机械三维与 DFM 当前仍为 NOT_RUN；泪滴未执行时同样为 NOT_RUN。`check` 可沿用与当前输入、文件及实际板匹配的冷开收据分项，仍明确标出其证据来源。

宿主工具隔离尚未实现；`approve` 只记录流程确认。详细证据与限制见 `06-docs/reports/AI交互式PCB工作流-第三阶段开发与验证报告-2026-10-28.md`。

已有铜接续任务在 `ADOPTED_REWORK` 阶段可用 `revise-adopted-input` 留证纠正完整旧来源字段；
未接铜目标沿用逐件源码移动与原生读回。旧间距只在涉及对象的完整原生快照均未变化时保留
PENDING，目标和新缺陷仍严格拒绝，最终审阅不豁免。用法见
`06-docs/reports/PCB-routed-source-adoption-2026-11-18.md`。

### 已有铜电气要求修订

已进入 `ROUTING` 的当前工程也可用 `revise-adopted-input --request <file>`
追加上述信号或电气要求（不接受位置/朝向修订 schema）。入口核对当前有效
批准、完整源输入、已保存 revision 与实际几何，执行保存、确认关闭 writer，
严格复核新要求下的布局和全部铜箔，保留输入前后全文及工程文件哈希。
它生成 `routing-electrical-*` 新审阅并清除旧批准，进入 `AWAITING_LAYOUT_REVIEW`；
检查返回的审阅后，用原有 `approve --stage routing --decision <file>`
记录当前真实委托决定，不得带 `budget`。旧预算、截止时间和历史证据保持。
本阶段审阅明确不包含新冷开和 DRC，最终仍必须完整冷开验收。
信号颈部可追加到既有网络，但不得覆盖已有 pad/layer，所有有限长度和源网
绑定继续检查。诊断例外及显式板厚工程沿用其专门冷开审阅流程。

独立地采用 `gndByPour:false` 时，电气修订可同时追加 `netWidths` 与
`groundNeckExceptions:[{net,exceptions:[{pad,layer,minWidthMil,maxDistanceMil,maxLengthMil,reason}]}]`。
仅允许源契约已有的 ground 角色，每网一条完整声明、最多32个有限焊盘出口，
不得覆盖旧声明或改变地网身份/连接策略。每个变化网络仍须完整电气依据。
实际网络按全部引脚映射；宽主干、局部短颈、候选、写入及最终独立宽度检查
使用同一约束。旧 `groundTrackExceptions` 仍不支持，不能作为验收豁免。

已有显式电源声明需要追加有限焊盘出口时，同一 schema 可提供
`powerNeckAdditions:[{net,exceptions:[{pad,layer,minWidthMil,maxDistanceMil,maxLengthMil,reason}]}]`。
它只追加尚不存在的 pad/layer 对，保留已有宽度、电流和旧例外，不可用来
改写旧条目。每网总计最多32个例外，逐项绑定源引脚与实际可用层；
同样要求完整 `electricalEvidence`，其中设计电流与原声明一致。追加声明
不证明当前铜合格，下一动作与最终审阅仍检查有限距离、累计长度、
物理最小宽度和全部净空。原预算不变，保存、关闭及哈希门禁与下述相同。

保存且确认关闭写会话后，可通过同一 `revise-adopted-input --request <file>`
追加电气要求。请求 schema 为 `pcb-adopted-electrical-revision/v1`，包含
当前 `observedRevision`、`expectedGeometryHash`、`expectedConstraintsSha256`、
真实 `source` 和 `approvedBy:agent-under-user-delegation`。允许追加
`netRoles:{<源网名>:power|clock|signal|ground}`、
`powerNets:[{name,widthMil,currentA?,neckExceptions?}]`、
`netWidths:{<源网名>:<mil宽度>}`。不能改写显式声明或降低原要求；既有
ground/power/clock 身份、独立地网策略和非电气输入保持。

`electricalEvidence` 每个变化网络恰好一项，字段为
`{net,pins,maxCurrentA,basis,currentCapacity:NOT_VERIFIED}`。`pins` 必须是
该源网全部精确的 `ref.pad` 成员；`basis` 写明电流假设和依据，不能把器件
额定上限当成实际负载。电源 `currentA` 如声明须与证据一致。可选
`neckExceptions` 使用已有有限电源短颈字段
`{pad,layer,minWidthMil,maxDistanceMil,maxLengthMil,reason}`，由真实焊盘和
完整路径检查，不为既有长细线自动豁免。

入口保存前后输入全文、原生文件清单及哈希，不派发原生写入、不续预算，
revision 前进使旧请求失效。归属验证重放完整连续台账并按每次事务当时
的留存输入重验；当前铜、下一动作及最终审阅仍按最新电气要求检查。
缺失或篡改历史、台账断档、当前输入哈希不符均进入恢复要求，不能退回
旧规则验收当前板。
