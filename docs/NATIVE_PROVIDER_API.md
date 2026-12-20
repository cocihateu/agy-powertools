# Native Provider API v1（fork 扩展）

这是 `cocihateu/agy-powertools` fork 的公共扩展约定，不是 Google 官方插件 API，也不是上游 Powertools 已提供的接口。主程序兼容性仍由配套 Lab 宿主负责。

## 三部分的更新责任

| 组件 | 责任 | 更新时替换 |
| --- | --- | --- |
| Powertools fork | 界面/统计、公共 API、独立宿主生命周期、网络与兼容更新 | 自己的插件目录 |
| 原生模型伴生插件 | Magpie 连接、协议转换、模型目录和管理页面 | 自己的平级插件目录 |
| Lab fork | 原生模型传输、Orchestrator 宿主接线和动态加载 | Lab 应用；不含另外两包的代码 |

伴生插件不得导入 `agy-powertools/lib/*`；只能使用宿主提供的 API 对象。Lab 只导入 `api/` 下的稳定入口。接口 v1 的破坏性修改必须升级 API 主版本，并在联合测试中拒绝不兼容组合。更新 Powertools 或伴生包需要重启目标宿主，但不需要重新构建 Lab。

## 注册协议

插件根下 `native-provider.json`：

```json
{
  "id": "agy-powertools-mods-native-models",
  "apiVersion": 1,
  "protocol": "gemini-cloud-code-json-v1",
  "modelPrefix": "agy-ext-",
  "entrypoint": "native-provider.cjs"
}
```

`activate(api)` 调用：

```js
api.registerNativeModelProvider({
  extendCatalogue(catalogue) { /* return a new extended catalogue */ },
  generate(envelope, response) { /* generate the selected external model */ },
  dispose() { /* optional cleanup */ }
});
api.registerSettingsPanel({title: '模型连接', entrypoint: 'ui.html', request(method, route, data) {}});
```

- 协议是 Lab 已使用的 Gemini/Cloud Code JSON 包络和 SSE response，不允许修改官方模型或账号字段。
- 注册表拒绝命名空间冲突、覆盖官方模型、占用官方枚举以及改写原有模型顺序。
- `dataDir` 由宿主明确传入，插件只管理自己的凭据和状态。目录加载不扫描执行任意插件，必须显式配置并保持插件启用。
- 当前 Lab Orchestrator 适配面向 `agy-ext-` 模型命名空间。未开放任意第三方权限/工具执行机制。

公共入口：`api/native-providers.mjs`、`api/desktop-host.mjs`、`api/network.mjs`、`api/host-update.cjs`。`api/compatibility.json` 为发布包的兼容声明。

## 更新：上游提醒与兼容发行版分开

设置 → 关于提供两个流程：

1. **检测上游更新**：只读 WhiteBr1ck/agy-powertools 的 Release 元数据，提示去自己的 GitHub fork 同步，不下载/安装上游原包。
2. **检查兼容版更新 / 更新兼容版并重启**：仅检查 cocihateu/agy-powertools 的 `vX.Y.Z-native.N` 兼容发行版。你手动同步/合并上游后，GitHub Action 通过测试再发布该版本；客户端点击后校验 SHA-256 和 API 版本，暂存并重启当前 Lab，下一次启动原子替换 Powertools 目录并在完成提交日志后将旧目录备份迁出 `plugins/` 至 `dataDir/backups/`（避免被 Antigravity 误扫描为插件）。

没有后台静默安装，也没有启动/12 小时自动检查。设置 → 关于中为兼容 fork 隐藏了“更新渠道”和“启动时自动检查更新”，仅保留手动“检测上游更新”和“检查更新”。`sync-upstream.yml`（工作流名 `Sync upstream and build compatible release`）支持在 GitHub Actions 一键手动触发：先在临时环境合并 `WhiteBr1ck/agy-powertools`（仅当冲突全部属于四个版本声明文件、且相对合并基线的 fork 变化只有构建版本号时自动采用上游版本），全量测试通过后直接非强推合并到 `main` 并立即通过 `workflow_call` 调用 `native-release.yml` 构建发布 `-native.<N>` 兼容版本；若存在真实代码冲突，则中止合并并报告冲突文件，`main` 保持不变。

源码中的 `package.json`、`package-lock.json`、`plugin.json`、Sidecar 版本跟随上游 `beta` 轨道（当前 `2.21.0-beta.16`）。**不要把 `-native.N` 写回源码主分支**：只在发布 Action 的临时 checkout 中生成这个发行号。这样常规上游版本升级不再重复撞上这四个文件。

后续推荐同步流程：如果 GitHub 仓库页 **Sync fork** 显示绿色 **Update branch**（无冲突），直接点击即可合并到 `main` 并自动触发 `Build compatible fork release`；若遇到版本文件冲突或不方便逐个合并，直接运行 **Actions → Sync upstream and build compatible release → Run workflow**，单次工作流即可完成合并、测试、推送 `main` 并发布兼容版。切勿点击红色的 **Discard N commits**。成功同步后 fork 显示 ahead 是正常现象，代表扩展 API 等定制提交被保留。

`native-release.yml` 在 main 更新或手动触发后：完整 Linux 测试 → 三包联合测试 → Stamp 独立构建号 → 打包 → 发布兼容 prerelease。普通 CI artifact 不等于可安装发行版。构建失败不会发布。客户端的兼容渠道会读取 fork 的 native prerelease；宿主托管模式下 `updateChannel` 锁定为 `beta` 且在界面隐藏，检测上游更新始终按 `beta` 轨道检查。

## GitHub 配置

- 功能分支合并到 main 后，仓库变量 `LAB_NATIVE_REF` 设置为 `main`（初始默认 `feat/native-companion-api`，供两边分支联测）。
- `sync-upstream.yml`（`Sync upstream and build compatible release`）需要 `contents: write` 权限：在合并上游 `beta` 并通过全量测试与三包契约测试后直接非强推到 `main` 并触发 `native-release.yml`；如遇源码冲突则中止合并并报告冲突文件，`main` 保持不变。
- 日常流程：客户端检测上游 → GitHub 同步/合并 → Action 构建发布成功 → 客户端检查兼容版 → 点击更新重启。
- 不要安装 WhiteBr1ck 的原版发行包覆盖此 fork，否则会丢失 Native API。兼容安装器会拒绝缺少 API 标记的包。

## 验证与限制

`node --test tests/native-provider-api.test.mjs tests/native-host-update.test.mjs` 检查接口隔离、源区分和更新失败保护；完整 `npm test` 保留上游回归。Lab 仓库另有三包联合测试。

Lab/Antigravity 升级仍可能改变宿主协议和渲染器锚点；稳定插件 API 不能消除这部分适配。原版凭据库与全局启动器不会在 Lab 托管模式复用，以免改动原版客户端。支持 `hostCapabilities.accounts` 的宿主可向 `startDesktopHost` 传入可选 `accounts` 适配器（`list`、`switchTo`、`remove`、可选 `reloadActive`），开放本人账号管理、侧栏切换、额度总览及上游 `autoSwitchAccount` 自动切号功能（保留分组筛选与 120 秒冷却）。Lab 适配器复用其独立的 `gemini:agy-lab-001` 登录槽和加密账号存储；Powertools 仅保存备注、排序和已验证归属的额度元数据，不读取或复制原版登录凭据。未提供账号适配器时，多账号及自动切号保持关闭；多设备用量同步、Powertools 外部子智能体和 `autoAllow` 保留上游功能；仅 fork 更新控制（自动检查、自动安装、更新渠道）与 macOS 冷启动重启由宿主管理并隐藏，避免使用原版更新流程覆盖兼容包；宿主托管模式允许用户自行开启 `autoAllow`（仅保存在隔离的 `dataDir`），并可按需在 Windows 桌面创建仅启动当前宿主可执行文件的独立快捷方式 `Antigravity Lab (Powertools).lnk`（绝不改动原版 Antigravity 快捷方式）。当前宿主安装升级通过重启应用，并非更新运行中的文件；目录被锁时保留现状并报错，不强制结束其他客户端。
