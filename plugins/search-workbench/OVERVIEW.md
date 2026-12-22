# Search Workbench (`search-workbench`)

多条件类别搜索工作台（类 Wiki / Jira / Sourcegraph 筛选体验），面向 Paseo 单宿主机内全部活跃、后台与已归档 Agent 及 Workspace 提供多维分面筛选、结构化查询双向联动、一键直达跳转与常用筛选视图持久化。

## 能力清单

- **多入口一键唤起**：
  - 侧栏一级入口：`多条件搜索工作台`（`addSidebarHeaderItem`）
  - Command Center 全局条目：支持中英文关键词搜索（`search`、`filter`、`facet`、`archived`、`搜索`、`筛选`、`归档`、`工作台`）
  - 全局快捷键：默认 `Mod+Alt+F`（可在 Paseo `Settings → Shortcuts` 中重新绑定）
  - 支持通过屏幕参数 `params.q` / `params.view` 直接带条件打开
- **多维分面筛选与结构化查询双向联动**：
  - 覆盖 7 个维度：`type:`（`agent` | `workspace`）、`state:`（`active` | `background` | `archived`）、`updated:`（`24h` | `7d` | `30d` | `90d`）、`project:`、`status:`（`running` | `attention` | `error` | `idle` 及原始状态值）、`provider:` / `model:`、`branch:`，以及自由关键字与引号短语
  - 内置全角转半角归一化（支持全角冒号 `：` 与全角空格）及中英混输自动拆词（如 `paseo搜索` 自动拆分为 `"paseo"` + `"搜索"`，AND 匹配标题、项目、工作区、分支、Provider/Model 与 ID）
  - 同维度多选为 **OR**，跨维度为 **AND**；采用 **Disjunctive Faceting** 计算分面计数，勾选同维度某项时其余可选项计数不归零
  - 左侧分面栏、顶部查询输入框与已选筛选胶囊三处实时双向同步，支持单点移除胶囊与一键重置
- **结果上下文与零阻力直达跳转**：
  - 桌面宽屏采用「左侧 `268px` 可折叠分面栏 + 右侧宽结果列表」双栏布局；窄屏 / 移动端自动切换为顶部横向预设条 + 全高纯 React Native 分面覆盖层
  - 点击活跃/已归档 Agent 直接打开对应会话（`navigation.openAgent`）；点击活跃 Workspace 直接打开工作区（`navigation.openWorkspace`）；点击已归档 Workspace 优先直达其最近会话（无会话时回退打开工作区）
  - 服务端单页 50 条分页增量加载，千级归档记录下响应流畅
- **常用筛选视图持久化**：
  - 内置 4 个只读快捷预设：`全部记录`（默认视图）、`活跃会话`、`最近 7 天已归档`、`运行中 / 需关注`
  - 支持命名保存当前组合条件，通过独立「管理视图 ⋯」完成重命名与二次确认删除，重启插件或 Paseo 后保留

## 设置与数据访问

- **无需额外密钥或外部网络**：插件 100% 通过 Paseo 公开插件 SDK（`paseo.workspaces.list`、`paseo.agents.list` 与生命周期 Hook）在当前选定宿主机内本地聚合元数据，不访问外部服务，不读取任何密钥或任务外数据。
- **本地存储路径**：
  - 自定义筛选视图：`${PASEO_HOME:-~/.paseo}/search-workbench-data/views.json`（原子写 `wx` 临时文件 + `fsync` + `rename`，带符号链接与目录越界拦截）
  - 安装后新归档 Workspace 增量记录：`${PASEO_HOME:-~/.paseo}/search-workbench-data/archive-workspaces.json`（由 `workspace.archive.after` Hook 增量记录）
  - 绝不向任何项目 Git worktree 写入文件。

## 限制与边界

- **已归档 Workspace 覆盖边界**：已覆盖全部活跃/后台/已归档 Agent、全部活跃/后台 Workspace、全部含会话的已归档 Workspace（经 `paseo.agents.list(includeArchived: true)` 自动聚合），以及安装本插件后新归档的空 Workspace（经 `workspace.archive.after` Hook 增量记录）。受 Paseo 公开插件 SDK 限制，**安装本插件前已归档且从未创建过任何 Agent 会话的空 Workspace 无法直接枚举**；当筛选范围包含已归档 Workspace 时，界面顶部会明确展示提示条。
- **不做对话正文全文检索**：首期仅检索元数据（标题、项目、工作区、分支、Provider/模型、状态、时间与 ID），不扫描聊天正文 transcript。
- **单机检索**：沿用 Paseo 页面顶部的宿主机切换器按单机独立检索，不做跨宿主机合并聚合。

## 开发与测试

```bash
cd plugins/search-workbench
npm ci
npm run typecheck
npm test
```
