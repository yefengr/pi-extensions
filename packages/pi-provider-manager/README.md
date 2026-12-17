# Pi Provider Manager

独立 Pi 通过 `/provider list` 管理供应商与账号，`/provider group` 管理分组，`/provider` 切换当前分支。Deck Host 使用 `/managed` 导出，离线预览不启动会话。`/storage` 提供维护脚本使用的配置读写。

V4 中，同组模型 ID 唯一，每条订阅线路单独选择 Codex 账号，生图账号按组另选。聊天和生图不会互相借用凭据。Deck 的项目默认与额度缓存由 Host 管理，不影响独立 Pi 的选择。

## 从 V3 迁移

停止共享配置根的 Pi 和 Deck，备份配置和凭据。此包只支持 V4，不包含迁移工具，也不会自动转换旧配置。已有 V3 配置须在包外单独转换一次：将原分组的 `codexAccountId` 分别设为每条订阅线路的 `accountId` 和该组的 `imageAccountId`，移除组级 `codexAccountId`，将版本改为 `4`。未绑定账号的组不新增绑定。保留 API 线路、各项 ID、默认组、原有认证槽和会话。

配套升级所有读取这一配置的进程后再启动。回退须先停写，恢复旧包与匹配的配置备份；若迁移后又变更了授权，先核对凭据引用，不能只替换一个文件。
