# Chrome PDF Ink Bridge (v1.3.0)

面向 **Windows + Chrome（兼容 Apollo/Artemis 平板扩展屏手写笔）** 的纯本地开源 PDF 手写批注、EmbedPDF 风格双主题工作区与离线学术词典阅读器（**仅专注本地 `file:///*.pdf`**，最小权限、不申请全网网页权限）：

- **原地原子覆写保存与保护**：拦截本地 `file:///*.pdf` 打开，支持 **`Ctrl + S` 零弹窗原地覆写磁盘原文件**（Python Native Messaging + 分片传输 + `.tmp` / `os.replace` 原子替换）。保存期间不锁画布、保留中途新画笔迹；无改动按 `Ctrl+S` 自动跳过写盘；支持 Windows 只读文件顶部提醒与一键解除；遇到无法解密的加密 PDF 会拒绝原地覆盖（保护原文件），仍可使用 **「下载副本」** 尝试导出。
- **HTTPS 静态壳联动 Gemini 侧边栏**：支持将构建产物 `github-pages-dist/` 托管至 `https://*.github.io` 或 `https://*.pages.dev`（配合 Service Worker v5 Network-First 离线缓存与 `bridge.js` 严格来源白名单校验），使本地 PDF 可直接配合 Chrome 右侧 Gemini 侧边栏使用。
- **EmbedPDF 风格双主题 UI**：浅/深双色主题、响应式顶部主栏 + 批注子工具栏（4 个快捷笔槽、双笔型、3 档压感灵敏度）+ 可折叠三合一左侧栏（缩略图 / 目录大纲 / 批注汇总）+ 底部悬浮页码跳转、返回上一位置与输入设备/掌压尺寸指示条。
- **专业手写平滑、防误触与套索**：
  - 压感钢笔采用 **One Euro Filter 实时平滑 + 70° 拐角保留重拟合 + `perfect-freehand` 压感笔锋**，写入标准 PDF `/Subtype /Ink` 的 **`/AP` 外观流**（同时保留 `/InkList` 坐标），完整兼容 `/Rotate` 与 `/CropBox` 非零原点页面。
  - 支持 **350ms 停顿自动图形吸附**（直线 / 箭头 / 矩形 / 圆与椭圆）、荧光笔自动拉直、**划词文本高亮 (`M`)**、中文安全文本框（`/Subtype /FreeText`）、整笔/局部切断橡皮擦（支持擦除旧批注）、**套索工具 (`L`)**（拖动 / 变色 / 删除）、默认开启的 **仅笔模式** 以及收紧优化的 **大面积掌压/手肘过滤**（手肘压屏时阻止滚动抢焦，不阻塞手写笔）。
- **离线 ECDICT 学术词典 + 传统 NMT 划词翻译**：
  - 划选 `≤ 2` 个英文单词（含拉丁字母）通过**常驻复用 Native Port** 秒查 SQLite `native-host/ecdict.db`（77 万+词条，含 `exchange` 还原与词干匹配），展示音标、发音、柯林斯星级、`CET4/CET6/TOEFL/GRE` 标签与中英释义；本地未安装/未收录时自动回退在线词典/NMT。
  - 划选句子/段落自动清理 PDF 断行连字符并走 Google Translate 传统 NMT（失败回退 MyMemory，不经过 LLM），卡片支持 **标亮**、**复制** 与 **`📌 贴为批注`**。

## 安装与更新步骤

### 1. 构建并加载 Chrome 扩展
（`extension/dist` 如已构建可直接跳到第 2 步）
```powershell
cd extension
npm install
npm run build
```

1. 打开 Chrome 地址栏输入 `chrome://extensions`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择 `extension\dist`（已加载过则直接点击卡片上的 **重新加载 ↻**）。
3. 点击该扩展的 **详细信息**，打开 **“允许访问文件网址（Allow access to file URLs）”**。
4. 复制详情页里显示的 32 位 **ID**。

### 2. 注册本地 Python 写盘宿主（无需管理员权限）
```powershell
cd native-host
.\install_host.ps1
```
按提示粘贴 32 位 Chrome 扩展 ID 即可。

### 3. （可选）下载离线 ECDICT 学术词典（约 851 MB SQLite）
```powershell
cd native-host
.\setup_ecdict.ps1
```
脚本将下载并解压 `ecdict.db` 至 `native-host\ecdict.db`（无需重启 Chrome，刷新 PDF 即可生效）。

### 4. 扩展弹窗与双向切换
* 点击工具栏扩展图标打开设置弹窗：勾选/取消 **“自动接管本地 PDF”** 即时生效；若使用 GitHub Pages / Cloudflare Pages 静态壳，填入精确的 `https://*.github.io/...` 或 `https://*.pages.dev/...` 网址并点击保存（扩展仅对该精确来源放行本地 PDF 读写）。
* 在阅读器右上角或弹窗内可一键切回 **Chrome 原生 PDF 阅览**（保留当前页码）；在原生预览本地 PDF 时，右上角会出现浮标一键切回 Ink Bridge。

### 5. 快捷键速查
| 按键 | 功能 | 按键 | 功能 |
| :--- | :--- | :--- | :--- |
| `Ctrl+S` | 原地覆盖保存 | `P` / `H` / `M` | 钢笔 / 荧光笔 / 划词高亮 |
| `Ctrl+F` | 文档内查找（再次点按钮关闭） | `T` / `E` / `L` / `V` | 文本框 / 橡皮擦 / 套索 / 选字 |
| `+` / `-` / `Ctrl+0` | 放大 / 缩小 / 重置缩放 | `Ctrl+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `B` | 显示/隐藏左侧边栏 | `?` | 打开快捷键速查弹窗 |
| `Esc` | 关闭弹窗/查找栏/套索选区 | 手写笔侧键/橡皮端 | 按住直接擦除 |
