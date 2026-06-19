# x_bookmark_to_get_biji

这是一个 Chrome 浏览器扩展。它会监听你在 X / Twitter 上点击“收藏/书签”的动作；收藏普通帖子时会保存帖子正文，收藏 X Article 长文章时会额外抓取文章正文和图片，并保存到 Get 笔记中。

扩展聚焦于 Get 笔记同步，同时保留本地 Markdown 下载、历史记录和自定义保存路径能力。

## 功能概览

- 收藏普通 X 帖子时自动保存作者、来源链接、正文、互动数据和相关链接。
- 收藏 X Article 时自动抓取文章标题、作者、来源链接、正文、互动数据和图片。
- 自动创建 Get 笔记文本笔记，正文使用 Markdown 格式，图片以 Markdown 图片链接写入。
- 首次使用会检查 `GETNOTE_CLIENT_ID` 和 `GETNOTE_API_KEY` 是否已配置；未配置时在页面卡片和扩展图标上提示。
- `GETNOTE_API_KEY` 使用 AES-GCM 加密后保存在本机 `chrome.storage.local`，`GETNOTE_CLIENT_ID` 也保存在本机，不会同步到云端。
- 可选自动下载 Markdown 文件到本地，支持 Native Helper 选择自定义保存目录。

## 安装扩展

1. 准备好本目录 `x_bookmark_to_get_biji`。

2. 打开 Chrome，进入：

   ```text
   chrome://extensions/
   ```

3. 打开右上角“开发者模式”。
4. 点击“加载已解压的扩展程序”。
5. 选择本项目中的 `x_bookmark_to_get_biji` 目录。
6. 浏览器工具栏出现 `x_bookmark_to_get_biji` 图标后，安装完成。

## 配置 Get 笔记

1. 打开 [Get 笔记开放平台](https://www.biji.com/openapi)。
2. 创建或进入你的开放平台应用，获取 Client ID 和 API Key。
3. 点击 Chrome 工具栏里的扩展图标。
4. 在“Get 笔记同步”区域填写 `GETNOTE_CLIENT_ID` 和 `GETNOTE_API_KEY`。
5. 点击“保存设置”。

如果你还没有配置 `GETNOTE_CLIENT_ID` 或 `GETNOTE_API_KEY` 就收藏 X 帖子或 Article，页面右下角会提示缺少的字段。填写并保存后，重新收藏内容即可同步。

## 使用方法

1. 打开 X / Twitter。
2. 找到一条普通 X 帖子或一篇 X Article 长文章。
3. 点击对应帖子的收藏/书签按钮。
4. 如果是 X Article，扩展会在后台打开隐藏标签页抓取文章内容；普通帖子会直接使用当前页面提取到的内容。
5. 页面右下角会弹出状态卡片：
   - 保存成功时显示 Get 笔记内链，例如 `https://biji.com/note/{note_id}`。
   - 未配置凭证时提示先填写 `GETNOTE_CLIENT_ID` 和 `GETNOTE_API_KEY`。
   - API 调用失败时显示失败原因。
6. 打开 Get 笔记，即可看到新保存的笔记。

## 保存到 Get 笔记的内容格式

扩展会创建 `plain_text` 类型笔记，内容结构如下：

```markdown
# 帖子正文或文章标题

> 来源: https://x.com/user/status/123456
> 作者: 作者名
> 保存时间: 2026-06-18 12:30
> 互动: 回复 0 · 转发 0 · 喜欢 0 · 浏览 0

## 原文

帖子正文或文章正文...

## 图片

![文章标题 - image 1](https://pbs.twimg.com/media/xxx?format=jpg&name=large)

## 相关链接

- [https://example.com](https://example.com)
```

默认会添加标签：

- 普通帖子：`X推文`
- Article：`X文章`
- `Get笔记`

## 本地 Markdown 归档（可选）

扩展默认可以在收藏时下载 Markdown 文件到本地。相关选项在“文件保存”区域：

- “自动下载 Markdown 文件”：开启后，每次收藏会下载 `.md` 文件。

默认保存位置是 Chrome 下载目录下的：

```text
Downloads/x_bookmark_to_get_biji/
```

如果要选择任意本地文件夹，需要安装 Native Helper：

1. 在扩展设置中点击“一键下载安装脚本”。
2. 在终端运行页面提示的命令：

   ```bash
   bash ~/Downloads/install-btl-native.txt
   ```

3. 重启浏览器。
4. 回到扩展设置，点击“选择文件夹”。

## 状态提示说明

| 提示 | 含义 | 处理方式 |
| --- | --- | --- |
| 已保存正文到 Get 笔记 | 文章已成功写入 Get 笔记 | 可点击或复制笔记内链查看 |
| 需要先填写 GETNOTE_CLIENT_ID 和 GETNOTE_API_KEY | 尚未完整配置 Get 笔记凭证 | 打开扩展设置填写并保存 |
| Get 笔记保存失败 | API 调用失败 | 检查 API Key、会员权限、网络或稍后重试 |

## 常见问题

### 1. 普通推文会保存到 Get 笔记吗？

会。普通帖子会保存当前页面可提取到的正文、互动数据和相关链接；X Article 会额外抓取长文正文和图片。

### 2. 收藏后提示需要填写 GETNOTE_CLIENT_ID 或 GETNOTE_API_KEY 怎么办？

点击扩展图标，在“Get 笔记同步”区域填写 `GETNOTE_CLIENT_ID` 和 `GETNOTE_API_KEY`，点击“保存设置”，然后重新收藏这条内容。

### 3. API Key 保存在哪里？

`GETNOTE_API_KEY` 保存在浏览器本机的 `chrome.storage.local` 中，并通过 AES-GCM 加密。`GETNOTE_CLIENT_ID` 也保存在本机。二者都不会写入代码文件，也不会通过 Chrome Sync 同步。

### 4. 为什么 Get 笔记里看不到图片？

扩展会提取 X Article 正文区域中可访问的图片链接，并写入 Markdown。若 X 页面没有渲染图片、图片链接过期、网络无法访问，Get 笔记中可能只显示正文。

## 开发与测试

安装依赖：

```bash
npm install
```

运行测试：

```bash
npm test
```

语法检查：

```bash
node --check background.js
node --check content.js
node --check popup.js
```

主要文件：

```text
x_bookmark_to_get_biji/
├── manifest.json       # Chrome 扩展配置
├── background.js       # 后台逻辑：内容抓取、Get 笔记 API、本地保存
├── content.js          # X 页面监听、内容提取、状态卡片
├── popup.html          # 扩展设置页面
├── popup.js            # 设置保存、API Key 加密、历史记录
├── popup.css           # 设置页面样式
├── content.css         # X 页面状态卡片样式
├── native-host/        # Native Helper
└── tests/              # Vitest 测试
```
