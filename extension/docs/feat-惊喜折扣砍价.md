# 惊喜折扣砍价（activity/bargain-shop）

> 活动期内自动对聊天里（全频道）出现的「惊喜折扣商城」分享卡「砍一刀」，只砍别人的、默认关闭。
> 面板：活动设置 → 基础设置 → 惊喜折扣砍价（`id: bargainShop`，默认 `enabled:false`）。

## 玩法与触发

- 活动「惊喜折扣商城」12/10–12/16 期间，玩家把商品卡分享到聊天；他人点卡片「砍一刀」帮其降价、**砍的人得奖励**。
- 本 feat 监听聊天消息（频道 `push` + 私聊 `pm` 两类信封都订阅 = 全频道），认出砍价分享卡即直发 4124，不点卡、不开 UI、不移动。
- 判据：`llm.t === ChatShareLinkType.BARGAIN(3)` 或带 `bargain_aid`（与 `feats/system/chat/classify.js` 同口径）。
- 分享者 uid = 聊天消息发件人（FUuid）；**自己的分享跳过**（砍自己无意义/必拒）。按 `uid|aid|itemId` 去重。

## 协议（公开 H5 实证）

- 分享卡对象（`ActivityDiscountShopBargainPanel.onClickShare` 构造）：
  `llm = {t:3(BARGAIN), bargain_aid, bargain_item_id, bargain_reward}`，作者 uid = 消息 FUuid。
- 砍（`onBtnBargainClick`，**V1 JSON `NET.send`**）：
  `RequestId.BARGAINSHOP_BARGAIN = 4124`，body `{aid:Number(bargain_aid), item_id:Number(bargain_item_id), uid:Number(FUuid)}`；
  应答 `s===0` 成功，`d`（JSON）含 `bargain_reward`（砍的人得奖励）。
- 求砍（本人分享后通知）走 `BARGAINSHOP_HELP = 4125 {aid,item_id}`，本 feat 不需要。
- 注册表：`scripts/protocol/registry/activity.mjs` cmd 4124。

## 调度

- 边沿触发（聊天 push 驱动），无周期扫描，不套 `createCycle`。
- 多卡串行 drain，每张前随机 1–3s（拟手速）；4124 在途闸门回 `CODE_NOT_SENT` → 3s 重试 ≤3；业务拒绝（已砍/次数满/未开）记 info 不重试。
- `pause` 摘聊天订阅；`runSeq` 世代号让 in-flight 循环收手。

## 活动窗口

- `constants.WINDOW_START_SEC/WINDOW_END_SEC` = 面板文案 2026/12/10 00:00 – 2026/12/16 23:59（+08:00）epoch；期外静默。
- 服务器时间不可判（=0）时放行（聊天卡仅期内出现，宁跑不漏）。
- 窗口闸只作用于发包动作（收卡/砍卡），不参与面板可用性。

## 面板可用性

- `available` 走 841 活动快照：`gameData.activityIsOpen('showUiType', 'ActivityDiscountShopPanel')` 明确为 false（列表里没有在期活动）时整卡置灰，悬停提示「惊喜折扣商城活动未开启」；控制器未就绪（null）按可用放行，不误灰。活动类型串 `SHOW_UI_TYPE_DISCOUNT_SHOP` 定义在 `constants.js`（同 `GameDefine.ActivityShowUIType`）。
- 置灰只影响观感：开关仍可提前启用/配置，动作闸仍由活动窗口 + 聊天卡驱动。
- 内联状态同口径：活动明确未开时显示「—」，活动期内显示本次已砍次数。

## 合规

只读游戏镜像（`api.js` 经 `core/game-api` 的 `gameData`）+ 直发 4124；不 OpenUI/不移动/不回写游戏数据；`offInCombat:false`（不行军不参战）。

## 风险与待办

- **活动尚未上线**：协议取自公开 bundle，尚未有本账号 dashcam 样本。活动开启后建议录一段（分享 → 手动砍一刀）跑对拍，确认 4124 的 JSON 形态与应答，必要时补 `scripts/verify-manifests/bargain-shop.mjs`。
- **uid 精度**：游戏端 `Number(FUuid)`；本实现安全整数范围照搬 Number、超出 2^53 的 64 位 uid 改传字符串防丢精度（待真机确认服务端接受形态）。
- **窗口写死**：活动复刻/换期需改为从 841 活动快照/配置推导，勿长期写死（`constants.js` 已标 TODO）。
- 活动次数/奖励以服务器为准，面板仅只读展示本次已砍次数。

## 验证

- 单测 `tests/feats/bargain-shop.test.js`：解析（llm/信封形态、linkMsg 嵌套、非砍价卡/al 缺字段）、去重键、窗口判定。
- 协议注册表闸门 `tests/protocol-registry.test.js`：4124 已登记。
