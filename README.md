# VSMoba

VSMoba 把 MobaXterm 的 SSH / SFTP 工作流带进 VS Code：会话、远程文件、全屏终端和多窗格分屏，都在编辑器里完成。

## 功能

- **会话管理**：SSH 会话和本机终端统一显示在 Sessions 视图，按工作区保存。
- **全屏终端**：每个会话打开一个独立的编辑器区终端标签页，不使用底部终端面板。
- **本机终端**：在 VS Code 内打开本地 shell，与 SSH 会话使用相同的标签页、分屏和会话操作。
- **终端分屏**：把当前前 2 / 4 个终端标签页合并成一个分屏页，支持左右、上下和 2×2 布局。
- **撤销分屏**：一键恢复被合并前的独立终端标签页。
- **远程文件**：SFTP 浏览、打开、编辑、保存、上传、下载、新建、重命名和删除。
- **快速连接**：支持 `ssh user@host -p port` 输入，也支持从 `~/.ssh/config` 导入主机。
- **认证方式**：自动尝试 ssh-agent、`~/.ssh` 默认密钥或指定私钥；密钥不可用时再询问密码。密码和私钥口令不会写入磁盘。
- **中文 / English**：界面跟随 VS Code 语言。

## 安装

```bash
code --install-extension vsmoba-0.6.2.vsix
```

安装后重载 VS Code：命令面板 → **Developer: Reload Window**。

要求：

- VS Code 1.85 或更高版本
- SSH 服务器支持 shell 和 SFTP
- 本机终端需要系统安装 `python3`

## 使用

### 新建会话

点击 Sessions 视图右上角的 **+**，选择：

- **本机终端**：创建一个本机会话并打开终端标签页。
- **远程 SSH**：在顶部输入连接命令。

SSH 输入示例：

```text
ssh root@192.168.1.10
ssh deploy@example.com -p 2222
ssh -i ~/.ssh/id_ed25519 deploy@example.com
```

连接成功后，会话会出现在 Sessions 中，终端在编辑器区打开。

### 打开终端

点击 Sessions 中的会话，即可打开或切换到它的终端标签页。每个会话只对应一个标签页。

### 分屏

右击终端标签页 → **VSMoba**，选择：

- 水平双分屏（左右）
- 垂直双分屏（上下）
- 四分屏
- 撤销分屏

分屏会按当前标签页顺序取前 2 或前 4 个终端标签页，合并成一个 `VSMoba 分屏` 标签页；不足的窗格显示「空白」。

### 撤销分屏

右击 `VSMoba 分屏` 标签页 → **VSMoba** → **撤销分屏**，或从命令面板执行 `VSMoba: 撤销分屏`。

### 远程文件

连接 SSH 会话后，在 **Remote Files** 视图中浏览远程目录：

- 单击文件在编辑器中打开
- 保存时自动写回远程服务器
- 右键可上传、下载、重命名、删除、新建文件/文件夹

### SSH Config

执行 `VSMoba: 从 ~/.ssh/config 导入`，选择主机后直接连接。

支持的字段包括 `HostName`、`User`、`Port`、`IdentityFile`。

## 命令

| 命令 | 说明 |
| --- | --- |
| `VSMoba: 新建连接` | 新建本机终端或远程 SSH 会话 |
| `VSMoba: 新建本机终端` | 创建本机会话并打开终端 |
| `VSMoba: 手动配置 SSH 会话…` | 使用表单配置 SSH 会话 |
| `VSMoba: 从 ~/.ssh/config 导入` | 从 SSH 配置导入主机 |
| `VSMoba: 连接会话` | 打开选中的会话 |
| `VSMoba: 断开连接` | 断开 SSH 连接并关闭终端 |
| `VSMoba: 在会话中新建终端` | 为会话打开终端标签页 |
| `VSMoba: 在编辑区打开 SSH 终端` | 在编辑器区打开 SSH 终端 |
| `VSMoba: 终端：单屏` | 分屏页显示 1 个窗格 |
| `VSMoba: 终端：水平双分屏（左右）` | 合并前 2 个终端标签页，左右排列 |
| `VSMoba: 终端：垂直双分屏（上下）` | 合并前 2 个终端标签页，上下排列 |
| `VSMoba: 终端：四分屏` | 合并前 4 个终端标签页，2×2 |
| `VSMoba: 撤销分屏` | 恢复分屏前的终端标签页 |
| `VSMoba: 复制会话` | 复制当前窗格对应的会话并打开新终端 |
| `VSMoba: 复制会话（新连接）` | 为选中的会话建立新连接 |
| `VSMoba: 复制已保存会话` | 复制一条会话配置 |
| `VSMoba: 编辑会话` | 修改会话配置 |
| `VSMoba: 删除会话` | 删除会话配置 |
| `VSMoba: 刷新远程文件` | 刷新 Remote Files |
| `VSMoba: 打开远程文件` | 在编辑器中打开远程文件 |
| `VSMoba: 打开远程文件到侧边` | 在侧边编辑器打开远程文件 |
| `VSMoba: 新建远程文件` | 新建远程文件 |
| `VSMoba: 新建远程文件夹` | 新建远程目录 |
| `VSMoba: 上传文件…` | 上传本地文件到远程目录 |
| `VSMoba: 下载…` | 下载远程文件到本地 |
| `VSMoba: 重命名…` | 重命名远程文件或目录 |
| `VSMoba: 删除…` | 删除远程文件或目录 |
| `VSMoba: 复制远程路径` | 复制远程文件路径 |
| `VSMoba: 显示连接` | 显示当前 SSH 连接列表 |

## 会话文件

会话按工作区保存在：

```text
.vscode/vsmoba/sessions.json
```

示例：

```json
{
  "version": 1,
  "sessions": [
    {
      "id": "…",
      "kind": "ssh",
      "name": "deploy@example.com",
      "host": "example.com",
      "port": 22,
      "username": "deploy",
      "authMethod": "privateKey",
      "privateKeyPath": "~/.ssh/id_ed25519",
      "remoteRoot": "/var/www"
    },
    {
      "id": "…",
      "kind": "local",
      "name": "本机终端",
      "host": "",
      "port": 0,
      "username": "",
      "authMethod": "password",
      "remoteRoot": ""
    }
  ]
}
```

密码和私钥口令不写入该文件。

## 开发

```bash
npm install
npm run compile
npm run typecheck
npm test
npm run package
```

本地演示 SSH / SFTP 服务器：

```bash
node --import tsx scripts/demo-server.ts .demo-remote 2222
```

## License

MIT
