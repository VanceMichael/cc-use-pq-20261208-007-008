# 海冰交接台

海上观测站、测绘班和调度岗通过小型归档交接同一区段的资料。台账按区段和周期保存已接受的冰量网格、航迹和通告。项目的示例资料均为合成输入，不能用于实际通航决定。

## 本地运行

使用 Node.js 22。项目锁定 TypeScript 及 Node 类型声明。环境准备完毕后运行：

    npm test
    npm run build
    npm run acceptance
    npm start

服务默认监听本地 4175 端口，PORT 和 ICE_DESK_DIRECTORY 分别指定端口和台账目录。请为每个运行实例指定独立台账目录。命令行工具使用同一种台账格式，通过 node dist/src/cli.js --help 查看本地命令。

HTTP 的 POST /archive 接收 application/octet-stream 类型的二进制归档，POST /inspect 查看解码结果而不写台账。GET /receipts 可按区段、指纹和处理状态过滤，GET /districts/{district}/brief 查看简报，GET /districts/{district}/archive?issuer=station 下载所选来源的数据。GET /health 返回服务状态。归档接收回复 committed、duplicate、blocked 或 invalid；blocked 的完整回执可以回查。

## 回执回收与出处保全

值班台运行多天后，在线台账 `ice-desk.json` 只保留当前工作周期与在线回执，硬预算为二十四兆字节（`ONLINE_LIMIT_BYTES`），在线回执上限 512 条。回收把陈旧回执迁入同目录的冷保全档案 `ice-desk-cold.json` 与内容寻址的原始归档目录 `cold-blobs/<指纹>.iced`：

- 分类：`bad-packet`（只记录截断、校验失败等坏包的 blocked 回执）、`expired`（只属于已被取代周期的结果）、`stale`（交付记录已被替换或撤出）、`protected`（仍在有效通告引用链上，或属于区段最新周期）。每条交接带单调递增、回收后不复用的**交接编号 `no`**。
- 回收是持锁的双档案事务：冷档案先落盘指纹索引与完整回执，再改写在线台账；重复执行幂等，并能恢复“冷档案已写、在线台账未改”的中断重叠。
- 冷档案保存 `指纹 -> 交接编号` 索引，因此回收后的迟到重投仍回复 `duplicate`（`location: "archived"`），不会被计为第一次接收；重启后 `new Journal(同目录)` 即可继续查询与续号。
- 按交接编号可查原始校验依据：SHA-256 归档指纹、原始字节、逐帧 CRC 与接受/错误状态（`GET /handovers/{no}`、CLI `handover DESK NO`）；`GET /handovers/{no}/archive`（CLI `handover-archive`）读回保全的原始归档字节。`GET /receipts?location=online|archived|all&no=` 与 `?digest=`（跨层回查）列出回执；`GET /reclaim?dryRun=1` 预览可清理范围，`POST /reclaim`（JSON 选项）执行回收，CLI 为 `reclaim DESK [--dry-run] [--hours N] [--before ISO] [--categories ...] [--numbers 1,2] [--include-protected]`（`compact` 为别名）。
- 接收时若在线回执条数或序列化体积触顶，`POST /archive` 回复 HTTP 507 与 `state: "space"`（CLI `receive` 退出码 3），正文含 `cleanable` 候选范围、各候选分类与预计释放字节；此时不写台账。先执行回收再重提即可。
- `GET /districts/{district}/brief` 的路线项附带 `handoverNo`（航迹来源）与 `advisoryHandoverNo`（通告来源）；CLI `provenance DESK DISTRICT [ADVISORY-KEY] [MINUTE]` 或 `noticeProvenance` 还原 `通告 -> 航迹 -> 网格` 的交接出处链，并标注每个节点是 `active`（仍在使用）还是 `expired`（已过期）。回收只迁移回执与校验出处，周期台账仍在线，`export` 交接下发照常按来源重新导出。

## 归档与记录

归档使用大端字节序。ICED 标记后依次是版本、来源、周期分钟、长度前缀的区段编号和记录数。每条记录依次保存类型、压缩标记、编号、存储长度、展开长度及存储字节校验和，之后是记录体。记录体以修订号开头。网格使用游程表示冰量，航迹引用网格并保存位置和相对分钟，通告引用两者并附级别、截止分钟和原因。

归档大小不超过 4 MiB。记录和整个归档的展开体积也有独立限制。能确认记录边界时，台账保留错误位置和原因并接收合格记录；无法确认结构完整性的归档只保留回执。收件先核对同来源和引用，再写入周期。查询及导出读取已提交的台账，已办归档按传输字节核对重投。

站点提供网格，测绘班可提供网格或航迹，调度岗提供通告。相同编号应核对修订和来源，冲突内容会出现在回执上。航迹只引用同一周期的网格，通告的航迹和网格需要一致。低置信度、路径超界和已到期的记录不会成为当前通告的依据。
