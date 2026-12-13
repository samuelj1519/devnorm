# 可靠性修复实施记录

用户已确认[方案](../../docs/architecture/reliability-repair-plan.md)与[验收表](../../docs/architecture/reliability-acceptance.md)，授权完整实现、测试与本地提交。两个文件保留开工前的原文。真实合入、推送、发布和安装另行授权。

## 设计前审

基线 `1bd81cc929767e82caa3c92e17a3237a39f0f216`，文档提交 `165bf658`。任务 `dn-repair` 第 1 版，作者 `root-impl`，非作者 `prior_formal` 在新会话核对了设计、架构、原模型与外部验收材料，登记 `prev-99c4a488`，结论 PASS。

- 方案 SHA-256 为 `26da1ad5ee73f01df6ef0ce720e7e5f87ba60fd0cb164052b1d30a05115e9f60`。
- 验收表 SHA-256 为 `ac95585657495bec1d373cd7ebd7dbc765eea316da53f74403446e1ec48025bf`。

先实施模型、新测试及 C/D 独立部分。A/B 的运行代码须等模型和映射补审通过。旧日志的 7+2 项失败仅作为历史输入。

## 模型与实现映射补审

`prior_formal` 核对 11 个输入和生成物后批准 A、B 开工，结论 PASS。相对基线运行 `git diff --binary -- spec spec.lock.json src/spec/schema.ts standard | shasum -a 256` 得 `87877297353f5e09105a23d43d23f9b3810a8cfbda479f479ef1eb0510b89e1c`，其中 `spec.lock.json` 为 `1325cb2d5d7f57c140903d93988c3e4cda839220e201d87a70e951f2f50753b4`。主工作区逐文件回读一致。

Lean 任务样本对应路由、前审、候选、贡献和终审，四类目标操作使用一致的职责。ReleaseRefs 的意图、观察和发送对应原操作、两端完整引用回读及按旧值原子更新。模型假设单个已认领操作，两个可写模式共用抽象端点。真实并发认领、跨模式与跨地址、迁移、多任务和 CLI 差分另行验证。模型作者运行证明和协议变异，非作者复算输入并核对映射与标准。

## 最小源码副本兼容

旧回归在只复制文档及在仅含冒烟测试的仓库执行链接检查。方案中 13 处指向源码或测试的路径改为行内文本，保留所有原行号。非作者 `prior_formal` 将新文件与 `165bf658` 对比，确认除此之外逐字节相同，验收表未变。任务第 2 版 SHA-256 为 `aa067eb3656a6e3219ef962ea0459cd12c6c8aeb0552ddc4414cb1591b04335d`，记录 `prev-40a09e20`，PASS。
