# pi-clipdrop

把 **Windows 笔记本上的剪贴板图片和拖拽文件**直接送进跑在远端机器上的 [pi](https://pi.dev) 会话——跨 SSH，不拷密钥、不另起服务。

pi 原生 Ctrl+V 只在「pi 和你共用一块剪贴板」时有效；SSH 到无桌面的机器后，剪贴板图片进不来，拖文件只会插入一个远端不存在的 `E:\...` 路径。pi-clipdrop 走一条 SSH 反向隧道拿回真正的字节。思路参照 [pasky/pi-ssh-image-clipboard](https://github.com/pasky/pi-ssh-image-clipboard)（macOS 向），本包提供 **Windows helper**，并把「拖拽路径自动上传」并了进来。落盘命名/防覆盖逻辑与 pi-mobile 的文件附件同源。

## 它做什么

| 你在远端 pi 里… | 发生什么 |
|---|---|
| **Ctrl+V**（剪贴板里有图） | 从笔记本取回 PNG → 存到 `<会话目录>/.pi-drop/clipboard-<时间>.png` → 把路径插到光标处 |
| 粘贴/手打 **`E:\demo\录屏.mp4`** 提交 | 提交前拦截：经隧道拉取文件 → 存进 `.pi-drop/` → 消息里的路径被换成远端路径，pi 直接 read |
| **`/clip`** | 上传剪贴板图片；**`/clip D:\x.zip`** 上传指定文件（路径进输入框） |

隧道不通时一切保持原样（不误改消息），最多一条提示；桌面/本机 pi 上整个扩展自动禁用，不遮挡原生 Ctrl+V。

## 安装

### 笔记本（客户端）：一条链路的 Rust agent（推荐）

`agent/` 是一个单二进制（Windows/macOS/Linux），自己把三件事全干了：

- 本机 loopback 上应答剪贴板 PNG / 文件读取；
- **自己维持到每台服务器的 `ssh -N -R` 隧道**（掉线自动重连），不需要动 sshd 配置、不需要改 ssh config、不需要计划任务脚本；
- `install` 子命令注册开机自启（Windows 计划任务 / macOS LaunchAgent）。

```powershell
clipdrop-agent.exe add root@122.51.131.160   # 服务器 = 你平时 ssh 的那个 target（端口写进你的 ssh config 即可）
clipdrop-agent.exe install                    # 开机自启 + 立即启动
```

macOS 用同一份源码：`cargo build --release`，二进制路径相同。
端口：本机 `127.0.0.1:7798`、远端 bind `127.0.0.1:7799`，可用环境变量 `CLIPDROP_LISTEN` / `CLIPDROP_REMOTE_PORT` 改。

<details><summary>没有 Rust 环境时的备选：ps1 helper（仅 Windows）</summary>
`helper/install.ps1`（需自己在 ssh config 加 RemoteForward）。</details>

### 每台远端机：装扩展

pi 端（在服务器上）：

```bash
pi install <本仓库路径或 git 地址>     # 或开发时 pi -e ./extensions/clipdrop.ts
```

### 重连 SSH，开 pi，试

```
Ctrl+V          # 先随手截个图
/clip D:\x.txt  # 或直接给路径
```

## 原理

```
笔记本剪贴板/磁盘
  └─ clipdrop-agent（Rust，127.0.0.1:7798）同时为每台服务器维持
       ssh -N -R 127.0.0.1:7799:127.0.0.1:7798 user@server —— 复用你已配好的 ssh 认证
远端 sshd 在 loopback 绑 7799
  └─ pi 扩展（Ctrl+V / input 改写 / /clip）→ 存 <cwd>/.pi-drop/<净化名> → 把远端路径交给 pi
```

协议每连接一行：`PING`→`OK 0`；`PNG`/`FILE <path>`→`OK <len>\n<bytes>` 或 `ERR <原因>`。

安全边界：扩展只连 loopback；文件名净化（去路径、去前导点、去控制字符）、**永不覆盖**已有文件（重名加随机后缀）；单文件 100MB 上限；`input` 改写只作用于你键盘交互提交（`source === "interactive"`），不会碰 RPC/扩展注入的消息。

## 限制

- mosh 不能转发端口——用裸 ssh 或 et（参考 pasky 的仓库怎么做 et）。
- 只处理 `X:\...` 盘符路径；UNC（`\\srv\share`）不管。
- 多台笔记本同时接一台服务器时共用一个端口，先到先得（剪贴板来自当前占着 7799 的那台）。
- helper 单线程串行服务，大文件传输时别的请求会排队。
