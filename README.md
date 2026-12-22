# 我的工作台 · DSH 插件

「我的工作台」是 DeepSeek Harness 的个人工作台插件，提供 Daily、笔记、项目、待办、日记、Wiki、问答和图像生成等功能。本仓库仅跟踪源码、测试和项目配置，不包含使用者的数据。

## 开发

使用 Node.js 24，并在与 `package.json` 中 DSH 依赖兼容的宿主上加载插件。

```sh
npm ci
npm --prefix cm ci
npm run build:editor
npm test
```

`npm run build:editor` 生成宿主运行所需的 `client.cm.js`，该构建产物不纳入 Git。

## 本地配置

部署时在宿主进程环境设置服务地址和路径；凭据由宿主的凭据服务管理，不写入 Git。

| 环境变量 | 用途 |
| --- | --- |
| `MY_WORKBENCH_STRATA_BASE_URL` | Strata 模型服务；默认使用回环地址 |
| `MY_WORKBENCH_COMFYUI` | 本地 ComfyUI；默认使用回环地址 |
| `MY_WORKBENCH_MACBOOK_HOST` | 可选 SSH 目标，不设则不建立隧道 |
| `MY_WORKBENCH_COMFYUI_MAC` | 可选 ComfyUI 隧道入口 |
| `MY_WORKBENCH_DOSSIER_DIR` | 可选人物档案目录 |

数据、备份单独保留在本机。提交前用 `git diff --cached` 审核待提交内容。
