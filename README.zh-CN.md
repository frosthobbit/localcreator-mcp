# LocalCreator MCP

从可信 MCP 客户端续接指定的 Codex Desktop 原聊天，按请求号复查该轮回复。非 OpenAI 官方项目。Windows 10 19045、Node 24.21.0、npm 12.2.0、Desktop 26.1218.14179.0、内置助手 26.1218.102019 实测。只调用本机已有组件，不随包附带，更新后需复核。

### 桌面聊天：先只读，再明确开通发送

在同一 Windows 账号下登录并只开一个 Desktop 实例。用同一普通本地项目里的两个聊天，一个作为真实来源，一个作为目标，目标至少有一轮已结束。使用聊天 ID，不用标题。安装 Node，在源码目录运行：

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
$project = Read-Host '项目绝对路径'
$target = Read-Host '目标聊天 ID'
node scripts/setup.js $project $target
$grant = Read-Host '粘贴刚输出的只读配置文件路径'
node examples/desktop.js $grant list
```

确认目标正确、确实允许发送后再执行。原生续接沿用目标会话权限，可能触发真实操作和计费，不受下面独立模式的只读限制。

```powershell
$source = Read-Host '同一项目内自己的来源聊天 ID'
node scripts/setup.js $project $target --send-from $source
$sendGrant = Read-Host '粘贴新的发送配置文件路径'
node examples/desktop.js $sendGrant send "将上轮计数器的数值加八，只回复数字，不调用工具。"
$rid = Read-Host '原请求号'
node examples/desktop.js $sendGrant status $rid
```

其他本地 MCP 客户端使用安装结果中 client 的 command 和 args。list 仅列已授权目标，issue 领取编号，continue 使用该编号、目标 ID 和提示，status 查到结束才释放写入。超时只查原号；忙碌或状态未知不重发。审批由本人在 Desktop 处理。仅回查最近十轮，记录缺失可能阻止后续发送。不要与人工同时输入。

配置和账本位于本机 LocalAppData 下的 LocalCreator-MCP。关闭客户端并停用发送配置可撤销权限；另建只读配置不会撤销旧授权。已送达任务可能继续运行。卸载前先核对未决请求。不要公开配置、日志和会话数据。

实测：原聊天初值 3721，续接只要求加八，得到 COUNTER-3729，重连后仍返回同一轮。首轮通过 Desktop 工具建立，再从桌面输入框接手加一，得到 COUNTER-3730，之后桥接仍能续接。沿用宿主权限，不另加逐条审核。测试会话已有写入权限，受限审批弹窗未实测。详见[英文限制说明](README.md)。

### 独立只读模式（可选）

使用 Codex CLI 创建任务，仅本连接可续接，不与桌面聊天互通。

实测 Windows 10 19045、Node 24.21.0、npm 12.2.0、Codex CLI 0.146.0。安装 Node 和 Codex 后，在源码目录用 PowerShell 执行：

```powershell
npm ci --ignore-scripts --no-audit --no-fund
npm test
node tests/host.js (Get-Command codex.exe).Source
```

出现 PASS 表示真实客户端和 App Server 用本地模拟回复完成了两轮，并核对了上下文、忙碌保护、去重和重启。无需登录模型；未验证真实账号推理。

### 自己使用

在隔离环境建两个互不嵌套的本地目录：无敏感内容的项目和独立 Codex 配置目录。单独配置模型、按需登录，勿启用外部工具。把 config.example.json 复制到源码及项目外，填写 project、profile、codex 三个真实绝对路径，不能用联接或快捷方式。解析程序路径见[英文说明](README.md)。

假设配置保存在 D:/LocalDemo/config.json，运行：

```powershell
node examples/counter.js D:/LocalDemo/config.json
```

示例客户端先要求描述计数器，再要求增加重置按钮。每次先 issue 取新编号，首轮 create，轮询 status，完成后用同一 thread_id 和新编号 continue。list 只返回本连接创建的会话。断线后不能再续写；回执不明只查原号，禁止换号重发。

仅连接可信客户端。项目授权限制会话目标，不是文件保密边界。提示和上下文可能发给模型，答案返回客户端，真实使用可能收费。审批不会自动通过。关闭客户端前等任务结束，卸载前保留独立配置目录及账本以便核实。详见 [安全说明](SECURITY.md)。本项目免费开源，采用 [MIT 许可](LICENSE)。
