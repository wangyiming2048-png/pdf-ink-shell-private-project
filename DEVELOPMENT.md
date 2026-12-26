# Chrome PDF Ink Bridge — 开发情况与发布维护记录

> 文档用途：记录项目当前架构、功能进度、本地开发测试流程以及 GitHub 提交与 Pages 自动部署指南。面向用户的安装与使用说明请见 [README.md](./README.md)。

---

## 一、项目概述与当前开发状态

- **项目定位**：面向 **Windows + Chrome（配合 Apollo / Artemis 将平板作为扩展屏手写）** 的纯本地、开源免账号 PDF 手写批注与学术阅读器。
- **整体架构**：
  1. **Chrome MV3 扩展**（`extension/`）：拦截本地 `file:///*.pdf` 打开、渲染 PDF、采集压感手写、管理批注与划词翻译，并通过 Native Messaging 与本地宿主通信。
  2. **GitHub Pages HTTPS 静态空壳**（构建产出 `github-pages-dist/`）：在 `https://` 域下运行阅读器前端（配合 Service Worker 离线缓存与 `bridge.js` 桥接），解决 `chrome-extension://` 页面无法共享给 Chrome 右侧 Gemini 侧边栏的问题。
  3. **Python 3 Native Messaging 本地宿主**（`native-host/`）：零第三方依赖，负责大文件分片原子覆写原 PDF、Windows 只读属性检测与解锁，以及本地 SQLite `ecdict.db` 只读查词。
- **主要技术栈**：
  - 前端：`pdfjs-dist` (`^4.10.38`)、`@cantoo/pdf-lib` (`^2.11.1`)、`perfect-freehand` (`^1.2.3`)、Vite 6 (`^6.2.0`)、Tailwind CSS v4 (`^4.3.5`)
  - 宿主：Python 3 标准库 + SQLite (`ecdict.db`，约 851 MB，本地安装、不入库)
  - 测试：`node --test` + Python `unittest`
- **当前基线**：截至 **2026-12-27**（v1.3.0，统一 `manifest.json` / `package.json` / `pdf_save_host.py` 版本号），已完成全量审计修复：安全边界绑定、本地专用模式、`/CropBox` 原点映射、加密 PDF 分级保护、保存并发快照、手肘掌压防抢焦及多项 UX/性能优化。

---

## 二、目录结构与核心模块

```text
chrome-pdf-ink-bridge/
├── .github/workflows/pages.yml     # GitHub Actions 自动测试、构建并部署 GitHub Pages
├── .gitignore                      # 忽略 node_modules、dist、github-pages-dist、ecdict.db 等
├── README.md                       # 用户向安装与快捷键说明
├── DEVELOPMENT.md                  # 本文档（开发与发布维护记录）
├── extension/
│   ├── package.json                # 依赖与脚本（dev / build / test）
│   ├── vite.config.js              # 打包 extension/dist 并同步生成 github-pages-dist
│   ├── viewer.html / popup.html    # 阅读器主界面与扩展弹窗
│   ├── public/
│   │   ├── manifest.json           # MV3 清单（当前版本 1.2.0）
│   │   └── sw.js                   # 静态壳 Service Worker（v4，Network-First + 离线回退）
│   ├── src/
│   │   ├── viewer.js / viewer.css / embedpdf-ui.js   # EmbedPDF 风格双主题 UI 与主控
│   │   ├── background.js           # 拦截 file:///*.pdf、消息代理、查词与 NMT 转发
│   │   ├── bridge.js / transport.js                  # HTTPS 静态壳与本地扩展通信桥
│   │   ├── native-return.js / popup.js               # 原生预览浮标切回 & 弹窗设置
│   │   ├── ink-renderer.js / ink-smooth.js           # 手写渲染与平滑封装
│   │   ├── brainotes-ink.js / brainotes-smooth.js /
│   │   │   brainotes-stroke.js / brainotes-snap.js /
│   │   │   brainotes-hit.js        # 移植自 brainotes 的平滑、重拟合、吸附与命中检测
│   │   ├── lasso-tool.js           # 套索工具（圈选未保存笔迹/文本框拖动、变色、删除）
│   │   ├── pdf-serializer.js / pdf-persistence.js    # /Ink+/AP、/FreeText 序列化与持久化
│   │   ├── touch-zoom.js           # GPU compositor 缩放与大面积掌压/手肘过滤
│   │   ├── selection-translator.js / translator-utils.js  # 划词查词、NMT 翻译与贴为批注
│   │   ├── pdf-search.js           # 文档内查找（区分大小写 / 全词匹配）
│   │   └── sidebar-panels.js       # 侧栏（缩略图 / 目录大纲 / 批注汇总）
│   └── tests/
│       ├── pdf-serializer.test.mjs
│       ├── touch-zoom.test.mjs
│       └── translator-utils.test.mjs
└── native-host/
    ├── pdf_save_host.py            # 分片接收、.tmp + os.replace 原子覆写、只读解锁、ECDICT 查询
    ├── run_host.bat                # Chrome 调起宿主脚本
    ├── install_host.ps1 / uninstall_host.ps1         # 注册/清理 HKCU NativeMessagingHosts
    ├── setup_ecdict.ps1            # 下载并解压 skywind3000/ECDICT SQLite 至 ecdict.db
    └── test_host.py                # 宿主与 ECDICT 单元测试
```

---

## 三、已实现功能与近期演进记录

### 1. 已实现的主要功能
1. **真·原地原子覆写保存与保护机制**：`Ctrl+S` 通过 Native Messaging 分片传输 + `.tmp` 临时文件 + `os.replace()` 原子覆写原文件（突破 64 MiB 限制，零弹窗、不进下载目录）；网页 PDF 支持下载副本；支持 Windows 只读文件顶部提醒与一键解锁；未保存改动退出/刷新/切换时弹窗确认。
2. **标准 PDF 注释层兼容的手写批注**：压感钢笔（One Euro Filter 平滑 + 70° 拐角保留重拟合 + `perfect-freehand` 笔锋），写入标准 `/Subtype /Ink` + `/AP -> /N` 外观流（保留 `/InkList`）；支持荧光笔（自动拉直）、划词文本高亮 (`M`)、中文安全文本框 (`/Subtype /FreeText`)、橡皮擦（默认整线擦除，可选局部切断）、套索工具 (`L`)、350ms 停顿图形吸附、4 个自定义快捷笔槽、双笔型（圆珠笔/钢笔）与 3 档压感灵敏度。
3. **HTTPS 静态壳联动 Gemini 侧边栏**：通过 GitHub Pages 部署静态空壳并启用 Service Worker 离线缓存，配合扩展 `bridge.js` 读取本地 PDF，支持 Chrome 右侧 Gemini 侧边栏直接使用。
4. **离线 ECDICT 学术词典 + 传统 NMT 划词翻译**：划选 `≤ 2` 个英文单词走本地 SQLite `ecdict.db`（支持词形还原、音标、Web Speech 发音、柯林斯星级及考试标签，未命中回退在线词典）；长句/段落自动清理 PDF 断行连字符并走 Google Translate NMT（失败回退 MyMemory，不经过 LLM）；支持复制及 `📌 贴为批注`。
5. **EmbedPDF 风格双主题工作区与触控优化**：浅色/暗色双主题、响应式顶栏与批注子栏、可折叠三合一侧栏（缩略图 / 目录大纲 / 批注汇总）、文档内超链接跳转与返回上一位置；默认开启“仅笔”模式；GPU compositor transform 丝滑缩放 + 视口虚拟化 + 大面积掌压/手肘过滤。

### 2. 关键提交里程碑

| Commit | 日期 | 变更摘要 |
| :--- | :--- | :--- |
| `v1.3.0` | 2026-12-27 | 全量审计修复：仅专注本地 `file://`；`bridge.js`/`background.js` 严格绑定精确 `remoteShellUrl` 与 `origin`；常驻复用 Native 查询端口 + 保存断连/tab 关闭清理；`/CropBox` 非零原点映射；加密 PDF 禁原地覆盖但可导出副本；保存期间不锁画布（快照差分清理）+ 无改动跳过；收紧掌压阈值并 `preventDefault` 防止手肘抢焦；`sw.js` v5 离线兜底；修复搜索旋转/Unicode 全词/侧栏竞态/暗色文本框/Tooltip 闪烁/套索性能与划词提示 |
| `1ded590` | 2026-12-26 | 移除 `touch·防误触`（pen touch 互斥锁），仅保留并优化大面积掌压/手肘过滤（双阈值、160px 邻近屏蔽圈 + 500ms 保持、600ms 回滚与角标尺寸显示） |
| `12c4707` | 2026-12-26 | 新增平板手写笔优先的掌压与手肘防误触机制 |
| `84b81f6` | 2026-12-25 | 打包 PDF.js `cmaps` 和 `standard_fonts`，修复中文 CJK CID 字体乱码 |
| `8d9a768` | 2026-12-21 | 通过逐页 compositor scaling 恢复丝滑 GPU transform 缩放 |
| `85d0ecd` | 2026-12-20 | 切换为 `@cantoo/pdf-lib`，支持空密码权限加密 PDF 的加载与保存 |
| `52e9534` | 2026-12-19 | 隐藏 PDF.js `hiddenCanvasElement`，修复缩放时黑屏问题 |
| `5981437` | 2026-12-19 | 修复 HTTPS 静态壳下的原生页切回浮标检测、升级 SW 缓存至 v4、优化窄屏响应式工具栏 |
| `73a0824` | 2026-12-19 | 提交完整源码并配置 GitHub Actions Pages 自动部署工作流 |

---

## 四、本地开发、测试与构建流程

### 1. 前端测试与构建
在 `extension/` 目录下执行：

```powershell
cd C:\Users\35124\.gemini\antigravity\scratch\chrome-pdf-ink-bridge\extension
npm test        # 运行 node --test tests/*.test.mjs
npm run build   # 同步产出 extension/dist 和 github-pages-dist
```

`npm run build` 中的 Vite `post-build-artifacts` 插件会自动完成：
- 拷贝 `pdf.worker.min.mjs`、`cmaps/`、`standard_fonts/` 到 `extension/dist/`；
- 清空并重新生成 `github-pages-dist/`（含 `index.html`、`sw.js`、`pdf.worker.min.mjs`、`assets/`、`cmaps/`、`standard_fonts/` 和 `.nojekyll`）。

### 2. Python 宿主测试
在仓库根目录执行：

```powershell
cd C:\Users\35124\.gemini\antigravity\scratch\chrome-pdf-ink-bridge
python -m unittest discover -s native-host -p "test_*.py" -v
```

### 3. 本地改动如何生效
- **修改扩展代码或构建产物**：运行 `npm run build` 后，打开 `chrome://extensions` 点击 **Chrome PDF Ink Bridge** 卡片上的 **重新加载 ↻**（加载目录指向 `extension\dist`）。
- **仅修改 `native-host/pdf_save_host.py`**：无需重新运行 `install_host.ps1`，直接刷新正在打开的 PDF 标签页即可生效。

---

## 五、GitHub 提交与 Pages 自动部署指南

- **远程仓库**：`origin` → `https://github.com/wangyiming2048-png/pdf-ink-shell-private-project.git`
- **默认分支**：`main`

### 1. 标准提交流程
在推送前建议先通过测试与构建，避免 CI 失败：

```powershell
# 1) 测试与构建验证
cd C:\Users\35124\.gemini\antigravity\scratch\chrome-pdf-ink-bridge
python -m unittest discover -s native-host -p "test_*.py" -v
Push-Location extension; npm test; npm run build; Pop-Location

# 2) 检查改动并提交推送
git status
git add <要提交的文件或目录>
git commit -m "fix/feat: 简明说明本次改动"
git push origin main
```

### 2. GitHub Pages 自动部署
- 每次推送到 `main` 分支，都会自动触发 [.github/workflows/pages.yml](./.github/workflows/pages.yml)：
  1. 在 `ubuntu-latest`（Node 22）执行 `npm ci` → `npm test` → `npm run build`；
  2. 将产出的 `github-pages-dist` 上传并部署到 GitHub Pages。
- 也支持在 GitHub 仓库 **Actions** 页面选择 **Deploy PDF Ink Bridge to GitHub Pages** 手动点击 `Run workflow`（`workflow_dispatch`）触发。

### 3. 切勿提交的文件（已写入 `.gitignore`）
- `extension/node_modules/`、`extension/dist/`、`github-pages-dist/`（均可由 `npm run build` 或 GitHub Actions 自动生成）
- `native-host/ecdict.db`（本地词典库，约 851 MB，通过 `native-host/setup_ecdict.ps1` 安装）
- `native-host/com.local.pdfinkbridge.json`（含本机路径与本机 32 位扩展 ID，由 `native-host/install_host.ps1` 生成）
- `__pycache__/`、`*.py[cod]`、`*.tmp`、`*.log`、`.DS_Store`、`Thumbs.db`

### 4. Service Worker 缓存更新说明
- [extension/public/sw.js](./extension/public/sw.js) 当前 `CACHE_NAME` 为 `pdf-ink-bridge-shell-v5`，且对 HTML 壳与同源静态资源均采用 **Network-First（联网优先、离线/5xx 回退缓存、未命中返回 503）** 策略，所有缓存写入包裹在 `event.waitUntil()` 中。
- 一般情况下 GitHub Pages 部署完成后，刷新一次页面即可拉取最新版本；如果修改了缓存结构或预缓存资源清单，建议同步递增 `CACHE_NAME`（如 `v5`）。

---

## 六、维护与开发约定（避坑备忘）

1. **双端生效范围要分清**：
   - 修改 `manifest.json`、`background.js`、`bridge.js`、`native-return.js`、`popup.js` 时，必须本地 `npm run build` 并在 Chrome 扩展页重新加载；
   - 如果启用了 GitHub Pages HTTPS 静态壳，修改 `viewer.html` / `viewer.js` / `viewer.css` 及手写/翻译/渲染相关模块后，除本地构建外，还需推送到 `main` 并等待 Pages 部署完成。
2. **守住两项核心底线**：
   - 批注继续写入标准 PDF `/Subtype /Ink`（含 `/AP -> /N` 外观流与 `/InkList`）和 `/Subtype /FreeText`，保证跨 PDF 阅读器兼容与可擦除；
   - 保存继续走 Native Messaging 分片传输 + `.tmp` 临时文件 + `os.replace()` 原子覆写，不退回浏览器下载目录式假保存。
3. **跨机/重装恢复提醒**：新环境需重新加载 `extension/dist` 并开启 **允许访问文件网址**，运行 `native-host/install_host.ps1` 注册扩展 ID，并按需运行 `native-host/setup_ecdict.ps1` 下载离线词库。
