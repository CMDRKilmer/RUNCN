# 隐私权政策 / Privacy Policy

**琉璃小工具（Refined PrUn 中文版）**

最后更新日期：2026年12月16日

## 概述

琉璃小工具是一款用于增强 Prosperous Universe (PrUn) 游戏界面的浏览器扩展。我们重视用户隐私，本政策说明本扩展如何处理用户数据。

## 数据收集

**默认情况下**，本扩展 **不会** 收集、传输或分享任何用户个人信息，也不会在扩展启动时向组织看板服务器发送在线统计上报请求。

仅当用户主动启用或操作以下明确标注为「可选」的功能时，本扩展才会按对应说明发送必要数据。

## 启动在线统计上报（默认关闭，用户可选）

本扩展在 `XIT SET → 游戏设置 → 隐私与数据上报` 中提供「启动在线上报」开关，**默认关闭（opt-in）**：

- **关闭时（默认）**：本扩展启动阶段不会采集任何账号字段，也不会向组织看板服务器发送在线上报请求；
- **用户主动开启后**：每次加载游戏完成时，本扩展会向组织看板服务器（`https://prun.kilmer.cn/board/users/report`）发送一次 HTTPS POST 请求，包含当前登录账号的 `prunUsername`（PrUn 用户名）、`companyCode`（公司代码）与 `displayName`（显示名，同用户名），用于统计扩展在线用户数；
- 对应 Firefox AMO 清单声明为 `data_collection_permissions: { required: ["none"], optional: ["technicalAndInteraction", "personallyIdentifyingInfo"] }`；
- 用户可随时在 `XIT SET → 游戏设置 → 隐私与数据上报` 中关闭该开关，关闭后下次启动起不再发送任何上报请求。

## 公开只读游戏数据接口（无个人信息）

为提供行星名称与星域查询等界面增强功能，本扩展在启动时会向社区公共只读 API（`https://rest.fnar.net/planet/allplanets`，FIO）发起一次 GET 请求以拉取公开的行星列表元数据。该请求为纯只读公开数据拉取，不包含任何用户账号、公司代码或个人身份信息。

## 本地存储

本扩展使用浏览器的 `chrome.storage` API 在本地保存用户的扩展设置和偏好配置。这些数据仅存储在用户本地浏览器中，不会传输至任何外部服务器。

## 主机权限

本扩展的浏览器主机权限（`host_permissions`）仅限于 Prosperous Universe 游戏页面（`apex.prosperousuniverse.com`），用于在游戏页面内注入界面优化功能，不会在其他网站上运行或读取其他网站的页面数据。

## 云端配置同步（手动触发，用户可选）

本扩展在 `XIT SET → 游戏设置 → 云端配置同步` 中提供手动云端配置同步功能，**默认不发起任何自动请求**，仅在用户显式点击「刷新状态 / 测试连接」「上传到云端」「从云端拉取」「删除云端」按钮时触发：

- **同步范围**：包含全量扩展配置与本地业务数据（含财务历史等 `userData` 内容），但**始终在上传前剥离所有敏感密钥**（翻译服务 API Key 与 S3 Secret Access Key 仅保留在本地加密密钥通道中，绝不上传至云端）；
- **琉璃云模式（`https://prun.kilmer.cn`）**：复用 `XIT ORG` 登录态（Bearer JWT），以 gzip 压缩二进制流向组织后端存取当前账号的配置备份；
- **自定义 S3 模式**：由浏览器直接向用户自行配置的 S3 兼容存储端点（如 Cloudflare R2、AWS S3、MinIO、阿里云 OSS、腾讯云 COS）发起 AWS Signature V4 签名请求；扩展不会将用户的 S3 密钥或配置中转至任何其他服务器。

## 第三方翻译服务（用户可选）

当用户主动启用聊天翻译功能并在 XIT SET 翻译设置中配置第三方翻译服务（如 Microsoft Translator、Google Translate、DeepL、Anthropic Claude、Google Gemini、OpenAI、DeepSeek、MiniMax、智谱 GLM、通义千问、Moonshot、百度千帆、腾讯混元、零一万物、阶跃星辰、Hugging Face 或自定义 HTTP 翻译接口）时：

- 翻译功能仅在用户点击消息或输入框旁的"翻译"按钮时显式触发，扩展不会自动翻译或自动发送任何内容；
- 待翻译的聊天文本会通过 HTTPS 直连用户配置的翻译服务商 API；
- 用户在该设置页填写的 API 密钥保存在本地浏览器存储中，扩展不会上传、转发或中转密钥至除用户所选服务商之外的任何第三方；
- 注意：扩展主代码运行在页面上下文中，与其他同源页面脚本共享运行环境。请勿在不可信的设备或被注入恶意脚本的页面使用本翻译功能。

## 其他第三方服务

除上述用户主动启用或配置的可选服务（以及用户主动打开并登录的 `XIT ORG` 组织看板等外部接口功能）外，本扩展不使用任何广告或默认追踪服务。

## 政策变更

如本隐私政策发生变更，将在本页面更新。

## 联系方式

如有任何隐私相关问题，请通过 GitHub Issues 联系：  
https://github.com/CMDRKilmer/RUNCN/issues
