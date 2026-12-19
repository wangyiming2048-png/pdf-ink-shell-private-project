# Chrome PDF Ink Bridge

面向 **Windows + Chrome（兼容 Apollo/Artemis 平板扩展屏手写笔）** 的纯本地开源 PDF 手写批注、EmbedPDF 风格双主题工作区与离线学术词典阅读器：

- **原地原子覆写保存**：拦截本地 `file:///*.pdf` 打开，支持 **`Ctrl + S` 零弹窗原地覆写磁盘原文件**（基于 Python Native Messaging + 分片传输 + 原子替换）。
- **EmbedPDF 风格双主题 UI**：1:1 复刻 `embedpdf/embed-pdf-viewer` 浅/深双色 Token 与三层紧凑工具栏（顶部 44px 主工具栏 + 居中悬浮批注子工具栏与 4 个快捷预设 + 可折叠缩略图/目录大纲侧边栏 + 底部悬浮页码跳转与输入源指示条）。
- **专业手写平滑与图形吸附（移植自 `swimmingbrain/brainotes`）**：
  - 压感钢笔采用 **One Euro Filter 实时平滑 + 70° 拐角保留重拟合 + `perfect-freehand` 压感笔锋**，写入标准 PDF `/Subtype /Ink` 的 **`/AP` 外观流**（同时保留 `/InkList` 坐标），跨软件可见且可整笔擦除。
  - 支持 **350ms 停顿自动图形吸附**（直线 / 圆与椭圆），并内置荧光笔、中文安全文本框（`/Subtype /FreeText`）、整笔橡皮擦（支持擦除旧批注）、笔指分离防误触、`Ctrl+F` 搜索原文，以及一键退回 Chrome 原生预览。
- **离线 ECDICT 学术词典 + 传统 NMT 划词翻译**：
  - 划选 `≤ 2` 个英文单词时，通过本地 Python Native Host 查询 SQLite `native-host/ecdict.db`（77 万+词条，含词形 `exchange` 还原与派生词干匹配），展示音标、Web Speech 发音、柯林斯星级、`CET4/CET6/TOEFL/GRE/牛津3000` 考试标签与中英释义（本地缺失或未收录时自动回退在线词典/NMT）。
  - 划选英文句子/段落时，自动清理 PDF 断行连字符并走 Google Translate 传统 NMT（`client=gtx`，失败回退 MyMemory，不经过任何 LLM）。
  - 支持顶部栏一键切换 **“划词：点『译』”**（悬浮 `译` 气泡点击展开）与 **“划词：自动弹”**，卡片底部支持 **复制** 与 **`📌 贴为批注`**（直接插入页面 `/FreeText` 批注，支持 `Ctrl+Z` 撤销与 `Ctrl+S` 原地保存）。

## 安装与更新步骤

### 1. 构建并加载 Chrome 扩展
（`extension/dist` 如已构建可直接跳到第 2 步）
```powershell
cd extension
npm install
npm run build
```

1. 打开 Chrome 地址栏输入 `chrome://extensions`。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择 `extension\dist` 目录（如果之前已加载，直接点击卡片上的 **重新加载 ↻** 即可生效）。
4. 点击该扩展的 **详细信息**，打开 **“允许访问文件网址（Allow access to file URLs）”**。
5. 复制详情页里显示的 32 位 **ID**。

### 2. 注册本地 Python 写盘宿主（无需管理员权限）
在 PowerShell 中运行：
```powershell
cd native-host
.\install_host.ps1
```
按提示粘贴刚才复制的 32 位 Chrome 扩展 ID 即可。

### 3. （可选）下载离线 ECDICT 学术词典（约 240 MB SQLite）
若希望单词查询 100% 本地秒查、零网络依赖并显示完整考试标签/星级，在 PowerShell 中运行：
```powershell
cd native-host
.\setup_ecdict.ps1
```
脚本将从 `skywind3000/ECDICT` v1.0.28 Release 下载 `ecdict-sqlite-28.zip` 并解压为 `native-host\ecdict.db`（无需重启 Chrome，下次打开或刷新 PDF 即可生效）。

### 4. 快捷键与操作指南
* 直接双击电脑里的 PDF 或拖进 Chrome，顶部状态显示 **“写盘就绪”**（若已安装词典会附带 ECDICT 就绪状态）即配置完成。
* 快捷键：`P` 钢笔、`H` 荧光笔、`T` 文本框、`E` 橡皮擦、`V` 选字/滚动、`Ctrl+Z`/`Ctrl+Y` 撤销重做、**`Ctrl+S` 原地覆盖保存**。
* 需要临时用 Chrome 原生预览器时，点击右上角 **“原生预览”**；点击扩展栏图标可全局开关自动接管（`ON` / `OFF`）。
