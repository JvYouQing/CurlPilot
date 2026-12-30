# CurlPilot

支持粘贴 cURL、也能手动填写的浏览器 API 调试插件（Chrome / Edge，Manifest V3），类似 Hoppscotch，但跑在浏览器里：没有跨域限制，能直接调内网和 `localhost` 接口，不需要代理服务器。

## 功能

- **手动输入**：方法、URL、Params、Headers、Body、Auth 都能自己填
  - Params 与 URL 里的 query 参数双向同步，每行可勾选启用/禁用
  - Body 支持 JSON（带格式校验与格式化）、form-urlencoded、form-data、Raw
  - Auth 支持 Bearer Token、Basic Auth、API Key（放 Headers 或 Params）
  - 可选携带浏览器里该站点的 Cookie（已登录状态）
- **粘贴 cURL**：把 cURL 粘贴到 URL 框、页面任意位置，或用「导入 cURL」按钮
  - 兼容 Chrome 开发者工具「Copy as cURL」的 bash 和 cmd 两种格式
  - 解析 `-X`、`-H`、`-d/--data/--data-raw/--data-urlencode/--json`、`-F`、`-u`、`-b`、`-A`、`-e`、`-G` 等参数，自动填到对应页签，填完可继续手动修改
  - 也能把当前请求「复制为 cURL」
- **响应查看**：状态码、耗时、大小，JSON 树形展示（对象/数组可折叠，支持全部展开/折叠）/ 原始文本 / 响应头，可复制、下载
- **保存请求**：把常用请求手动保存下来并自定义名字，左侧栏「已保存」页签里搜索、恢复、重命名、删除，不限条数；历史记录里的请求也能一键保存
- **历史记录**：左侧栏默认展开并停在「历史记录」页签，最近 50 次请求保存在浏览器本地，点开即可恢复重发（包含 Token，请勿在公共电脑留存）
- 当前请求自动保存草稿，关掉页面再打开还在
- Cookie、Referer、User-Agent 等浏览器禁止手动设置的请求头，通过扩展权限代为设置

## 安装（开发者模式）

1. 下载 `CurlPilot.zip` 并解压，或直接克隆本仓库（图标已在仓库 `icons/` 里，克隆后可直接加载；若图标缺失，运行 `python3 tools/make_icons.py` 生成）
2. 打开 Chrome `chrome://extensions`（Edge 为 `edge://extensions`）
3. 打开右上角「开发者模式」
4. 点「加载已解压的扩展程序」，选择解压后的文件夹
5. 点工具栏的 CurlPilot 图标，在新标签页里使用

## 已知限制

- form-data 的文件字段第一版按文本发送，cURL 里的 `@文件` 需要自己处理
- 自签名 HTTPS 证书的站点，需要先在浏览器里打开该地址并信任证书，否则请求会失败
- 集合、环境变量、多标签页暂未实现

## 开发

纯原生 HTML/CSS/JS，无构建步骤。cURL 解析与请求组装在 `assets/curl.js`（纯函数），有单元测试：

```bash
node --test tests/curl.test.js
```
