# 美国出口管制与制裁合规顾问

一个网页对话工具：用户描述交易场景，它先给出明确判断，再给出法律依据；事实不足时向用户确认。覆盖 BIS《出口管理条例》(EAR)、实体清单和 OFAC 制裁，侧重 AI 芯片与半导体设备。

回答前它会实时核查一手来源，而不是依赖模型记忆：

- BIS 实体清单现行条目（含脚注），来自 eCFR
- OFAC SDN 清单和非 SDN 综合制裁清单，来自 treasury.gov
- EAR 任意条款和商业管制清单 (CCL) 的现行文本，来自 eCFR
- 联网检索产品信息和近期规则变化

**本工具提供合规分析参考，不构成法律意见。** 模型可能出错，重大交易请由持牌律师或机构合规部门确认。

## 本机运行

需要 Node.js 22 或以上，无其他依赖。

```bash
cp .env.example .env   # 填入 ANTHROPIC_API_KEY
node server.js         # 打开 http://127.0.0.1:3000
```

## 部署到 Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/frankfang2025/export-control-advisor)

仓库中的 `render.yaml` 已包含部署配置。在 Render 后台填入 `ANTHROPIC_API_KEY`（使用中转服务时再填 `ANTHROPIC_BASE_URL`）。

应用没有登录功能。公开部署时请保留 `render.yaml` 中的用量限制（每个 IP 每小时 6 个问题、全站每天 150 个问题），否则任何访客都可以消耗你的 API 额度。全部配置项见 `.env.example`。

## 文件

- `server.js`：HTTP 服务、模型调用和工具循环
- `tools.js`：核查工具（实体清单、OFAC、eCFR、CCL）和结论自查规则
- `prompt.js`：系统提示词
- `public/`：前端页面
