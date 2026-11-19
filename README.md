# Nahida page chat

在 Chrome 或 Edge 里和纳西妲一起读网页、查资料。网页助手支持 OpenAI 兼容接口。配置 DeepSeek 官方 Flash 后，还可以直接搜索互联网、阅读链接、上传文档和追问来源。

### 使用 DeepSeek

1. 打开网页上的纳西妲，点击齿轮 → **模型与联网设置**。选择 **使用 DeepSeek 官方配置**，填写自己的 DeepSeek API Key 并保存。推荐模型为 `deepseek-flash`。
2. 在任一模式下直接提问。例如发「查一下 DeepSeek 最近更新了哪些 API，附官方出处」，或者粘贴公开链接让她总结。回答下方可展开引用来源，在新标签页里核对原文。
3. 需要对比多份资料时，可以在设置中打开 **深度思考**。快速模式适合直接阅读指定链接。深度模式会根据问题自主搜索、打开网页和页内查找。附图提问时，模型也可以按需以图搜图。
4. 用标题栏扫帚左侧的双图标切换对话模式。左边的星光是 **纯净模式**，使用你的消息、附件和按需搜索的公开资料。右边的窗口光标是 **网页操作模式**，还可以读取当前标签页，打开页面操作权限后，也能在同一轮先查资料，再把查到的内容填进当前页面。切换模式会清空对话，并同步到其他标签页。悬停在图标上可查看名称。

联网问答会使用设备本地日期理解「今天」「上周」等提法。首轮可生成会话标题。可在设置中开启联网内容审核。搜索与抓取由 DeepSeek 服务端执行，按实际用量计费。[官方联网工具指南](https://api-docs.deepseek.com/zh-cn/guides/web_tools/) · [官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

#### 文档和语音

- **读文件**。用回形针选择 PDF、Word、PowerPoint、表格或文本，可以和图片一起提问。点击发送后才上传。PDF、Word、PowerPoint 使用图文解析，可识别扫描文字和文档里的图表。追问会复用文件，上传到 DeepSeek 的文件有效期为 24 小时。图文解析按页计费。[文件解析指南](https://api-docs.deepseek.com/zh-cn/guides/document_parsing/)
- **音频转文字**。在任一模式中用回形针选择 120 秒、8 MiB 以内的音频文件。扩展会立即转写，把文字放进输入框供你编辑和发送。语音识别按音频时长计费。[语音识别指南](https://api-docs.deepseek.com/zh-cn/guides/asr/)
- **朗读回答**。在网页操作模式中，点击回答下方的「朗读」即可播放，再点一次停止。朗读按合成字符计费。[语音合成指南](https://api-docs.deepseek.com/zh-cn/guides/tts/)

功能：

- 打开任意网页后自动注入一个悬浮图标
- 悬浮图标支持鼠标拖动
- 拖动后会记住位置，下次打开网页继续沿用
- 点击悬浮图标可打开对话框
- 对话框支持拖动（拖拽标题栏）与调整大小（边缘/四角拖拽缩放）
- 对话框弹出位置会锚定在悬浮图标附近，并在超出页面时自动向内收敛
- 对话框显示时悬浮图标会自动隐藏，关闭对话框后恢复显示
- 对话框支持背景图（`assets/background.jpeg`）
- 扩展栏图标也会使用你的图片
- 主 Logo 为 `assets/floating-icon.png`（见下方「图标资源」）
- 支持 AI 对话（OpenAI 兼容接口），回复支持 Markdown 渲染
- 支持 `<think>...</think>` 思考过程展示（可折叠，类似 DeepSeek）
- 内置网页智能体：优先使用 OpenAI 兼容的原生 Function Calling；不支持时自动回退到兼容模式
- 支持发现并调用当前网页公开的 WebMCP 工具
- 内置 Browser Interaction Runtime：先生成可交互语义目标，再使用 `targetId` 操作精确元素，不让模型猜 CSS selector
- 识别原生控件、ARIA 控件、可见 `label` 代理、Vue/React 风格自定义 radio/checkbox/switch、可滚动容器，以及开放 Shadow DOM 内的目标
- 支持点击、选中、输入、下拉选择、按键、滚动、等待等操作；每次动作都会返回验证状态与证据，不会把“事件已派发”误报成成功
- 目标按视口、对话框/表单上下文与语义置信度排序；可用 `list_targets` 按区域翻页，避免固定前 35 个元素挤掉实际选项
- `targetId` 只表示当前快照里的临时句柄；页面重绘后会按 `questionKey:optionKey` 等稳定逻辑键、控件类型、名称、分组与指纹安全重绑，历史句柄只保留元数据不长期持有旧 DOM
- `get_page_state` 会额外返回 `questionCount`、`questionIds`、`questionTypes` 和题目摘要；题目完成进度按整题统计，多选选项不会分别虚增进度
- 设置面板中的“启用页面操作（全局）”开关默认关闭、切换后立即生效并保存在本地：关闭时插件仅读取页面内容，开启后可在所有可注入网页执行页面操作
- 纯净模式保留联网搜索，停用当前标签页的内容读取、控件操作、划词翻译和 WebMCP。
- 点击会先返回执行确认、再触发 DOM 点击，避免页面跳转销毁通信通道后误报工具超时
- 长任务使用动态 `ExecutionBudgetManager`：分别限制模型决策轮数、工具执行次数、实际页面变更次数、总耗时、重试与连续无进展轮次；预算来自用户明确的任务规模提示，并可随执行进度申请保留额度
- 调用页面工具后，面板会显示调用次数，以及已核验和待核验的操作数。任务因执行预算暂停时，可以点击「继续执行」。扩展会先刷新页面状态，再沿用已有的累计用量继续处理。
- 读取工具会尽量合并 **iframe 内**可注入 frame 的正文/可见文本/query 结果（跨域但同扩展权限的页面一般可读；极少数沙箱 iframe 仍可能无法注入）

页面操作目前以主页面文档为目标；iframe 仍支持内容读取，但不会被自动点击或输入，避免把元素定位到错误 frame。

### 使用 WebMCP

用支持 WebMCP 的 Chrome 打开已注册工具的网站。如果浏览器尚未开启 WebMCP，可在 `chrome://flags/#enable-webmcp-testing` 启用 WebMCP 并重启浏览器。打开纳西妲后，可以问「这个页面有哪些 WebMCP 工具？」。要调用网站工具，请先在设置中开启「启用页面操作（全局）」，再说明想完成的任务。

纳西妲通过 Chrome 的 `document.modelContext` 在当前标签页发现工具，只列出同源工具。浏览器未启用 WebMCP 或网站未公开匹配的工具时，仍可使用原有页面操作。参见 [Chrome WebMCP 指南](https://developer.chrome.com/docs/ai/webmcp/)。

页面操作说明：

- `get_page_state`：读取可见文本与排序后的语义目标，支持 `region`（`viewport` / `nearby` / `above` / `below` / `all`）和分页
- `list_targets`：不读取正文、仅按区域/页码继续列出目标
- `get_target_state`：读取单个目标当前的选中、展开、输入等状态
- `click`：按 `targetId` 点击一个元素，并验证可观察的变化；radio、checkbox、switch 会被拒绝，避免误触发
- `set_checked`：幂等地将 radio、checkbox 或 switch 设置为选中/未选中，并验证最终状态
- `type`：填写 `input`、`textarea` 或 `contenteditable`，可清空或追加内容
- `select_option`：设置原生 `select` 的 value 或 label
- `press_key`：向目标元素派发键盘事件；部分网站会拒绝非真实用户事件
- `scroll`：滚动页面或指定滚动容器，并验证滚动位置是否变化
- `wait`：等待页面异步更新

受浏览器安全限制，Chrome/Edge 内置页面、扩展管理页、部分 PDF 页面通常不能注入；跨域沙箱 iframe、封闭 Shadow DOM、canvas/WebGL，以及依赖“真实用户手势”的网站行为也可能无法操作。页面跳转会结束当前页面的对话，新页面加载后可继续使用悬浮窗。插件会把实际结果交给模型，不会假装操作成功。

为避免误把选项映射成自动答题器，运行时不提供按“题号/答案字母”批量答题或提交整卷的专用接口；模型必须基于当前页面明确返回的语义目标逐项操作，且每个选中目标在同一轮对话中最多物理激活一次。

## Demo

![demo](assets/demo.gif)

- 视频文件：[`项目演示.mp4`](项目演示.mp4)

对话框关闭方式：

- 点击右上角“关闭”按钮
- 按 `Esc`

## 目录说明

- `manifest.json`: 插件配置
- `content.js`: content script（由 `src/` 打包产物）
- `background.js`: MV3 service worker（由 `src/` 打包产物，负责调用大模型 API / 工具调度）
- `src/content/index.js`: 悬浮图标 + 对话框 UI + 工具执行
- `src/page/perception/`: 可见性、可访问名称、Shadow DOM 与自定义控件语义发现
- `src/page/registry/`: 目标注册表与重渲染指纹重绑
- `src/page/actions/`: 语义化点击、选中、输入、选择、按键与滚动
- `src/page/verification/`: 动作前后状态快照与结果验证
- `src/page/ranking/`: 目标排序与区域筛选
- `src/page/pageController.js`: 页面操作协议的编排入口
- `src/background/nativeAgent.js`: 原生 Function Calling 智能体循环
- `src/background/index.js`: 服务工作线程、兼容模式与 iframe 读取
- `src/background/executionBudget.js`: 动态执行预算、进度跟踪、软/硬阈值、无进展看门狗与预算批次
- `assets/floating-icon.png`: 主 Logo（你维护的源图，不会被脚本覆盖）
- `assets/floating-icon-cropped.png`: 由 `npm run icons` 从主图去边后生成，页面悬浮球优先使用

## 本地加载方式

1. 打开 Chrome 或 Edge
2. 进入扩展管理页
3. 打开“开发者模式”
4. 选择“加载已解压的扩展程序”
5. 选择当前目录

## 开发与构建

本项目使用 `esbuild` 将 `src/` 下的源码打包成根目录的 `content.js` / `background.js`（供 `manifest.json` 直接引用）。

### 环境变量（大模型配置）

可选：创建 `.env`（参考 `.env.example`）来调整公开的模型默认值：

- `LLM_API_BASE_URL`: OpenAI 兼容接口地址（例如 `https://api.openai.com/v1`）
- `LLM_MODEL`: 模型名

API Key 请在扩展的模型设置中填写。构建不会从 `.env` 读取或打包 Key。

- 构建一次：

```bash
npm install
npm run build
npm test
```

构建后请在扩展管理页点击“重新加载”，并刷新已打开的目标网页；content script 只会在页面加载时注入，单独执行构建不会更新已经打开的网页。

- 开发监听（修改后自动重新打包）：

```bash
npm run dev
```

## 图标资源（Logo）

1. 把你的主图放到 **`assets/floating-icon.png`**（建议带透明背景，方便自动去边）。
2. 生成扩展栏用 `icon-*.png` 和悬浮球用的 **`floating-icon-cropped.png`**（会按透明像素 **trim** 掉一圈空隙，再缩放进方框；**不会改写** 你的 `floating-icon.png`）：

```bash
npm install
npm run icons
```

3. `npm run build` 后，在 `chrome://extensions` **重新加载**扩展。

页面悬浮球：**优先** `floating-icon-cropped.png`，没有或加载失败则用 **`floating-icon.png`**。

若源图没有透明通道、四周颜色与主体接近，自动 trim 可能效果不大，需要在画图软件里把画布裁紧一点再导出。
