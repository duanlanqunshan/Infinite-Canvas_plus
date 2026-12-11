# AGENTS.md

## 结构与入口

- 后端是单文件 FastAPI 应用 `main.py`：路由、任务队列、WebSocket、各供应商适配、文件持久化和更新逻辑都在这里。直接运行 `python main.py`，监听 `0.0.0.0:3000`；不要猜测有 CLI 端口参数。
- 前端是无构建步骤的 HTML/CSS/原生 JavaScript，没有 `package.json` 或 bundler。`static/index.html` 是通过 iframe 切换页面的外壳，实际页面由 `/static/*.html` 直接提供。
- 普通节点画布主要在 `static/canvas.html` + `static/js/canvas.js`；智能画布主要在 `static/smart-canvas.html` + `static/js/smart-canvas.js`。修改交互时同时检查对应 HTML、CSS 和 JS，不要只改首页外壳。
- `static/js/i18n.js` 按固定顺序加载 `static/js/i18n/*.js` 语言模块；新增文案键应放进相应模块，而不是另建平行加载机制。
- `workflows/` 是 ComfyUI API 格式工作流及配置；`tools/` 下 Chrome 与 Photoshop UXP 插件各自独立，改动前先读其目录内 README。PS 插件依赖脚本顺序和全局 `DX` 命名空间，不能按 ES module 随意改写。
- `python/` 和 `packages/` 分别是随附的 Windows 便携 Python 与离线 wheel，不是应用源码。

## 安装与运行

```powershell
# Windows：安装脚本先试 packages/ 离线依赖，失败后才联网
.\安装依赖.bat
.\python\python.exe main.py
# 没有便携 Python 时改用：python main.py
```

```bash
# macOS / 系统 Python 3.10+
python3 -m pip install -r requirements.txt
python3 main.py
```

- 当前 Windows 一键启动器是 `Infinite-Canvas_plus_run.bat`，会检查/安装依赖并打开浏览器；部分教程中的 `启动服务.bat` 是旧名称。
- 服务入口为 `http://127.0.0.1:3000/`。`main.py` 末尾特意禁用了 Uvicorn 协议级 WebSocket ping，以兼容 Photoshop UXP；换用其他启动方式时不能假设行为完全等价。

## 聚焦校验

仓库没有配置 pytest、npm test、lint 或 CI。按改动范围运行：

```bash
# 修改 main.py：只解析语法，避免 import 的运行时副作用
python -c "import ast,pathlib; ast.parse(pathlib.Path('main.py').read_text(encoding='utf-8')); print('main.py syntax ok')"

# 修改画布 JS（也可替换为其他改动的 JS 文件）
node --check static/js/canvas.js
node --check static/js/smart-canvas.js

# 修改 HTML/JS 文案或 i18n 模块后必跑
node static/js/i18n/validate-i18n.js
```

以上检查不能替代页面验证；启动后至少检查 `/` 及受影响的 `/static/<page>.html` iframe 页面。真实生成会访问付费/远程供应商或默认 `127.0.0.1:8188` 的 ComfyUI，不要把生成、登录或更新接口当无副作用的冒烟测试。

## 运行时数据与副作用

- **仅导入 `main.py` 就会创建运行目录及 `API/.env`；启动服务还会整理/迁移素材，并重写 `static/*.html` 中的 `?v=` 缓存版本。** 不要为语法检查而 import，也不要在干净的 diff 中误把这些启动改写算作自己的修改。
- 版本显示和缓存 busting 以根目录 `VERSION` 为主要来源；静态 URL 的版本后缀还可能包含文件 mtime，不要手工“清理”这些参数。
- `API/.env`、`data/`、`assets/`、`output/`、`history.json`、`global_config.json` 都可能包含用户配置、密钥、画布或生成资产。不要打印密钥，不要用清理/重置命令处理它们，也不要把测试数据写进真实用户文件。
- 环境变量在 import 时从 `API/.env` 以 `setdefault` 加载，因此已存在的进程环境优先；修改配置后需要按应用保存逻辑或重启验证，不能假设文件变更会动态生效。
