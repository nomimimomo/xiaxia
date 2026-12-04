# 已核对接口与调用边界

核对基线：官方 SillyTavern 1.19.0 源码；手机提供的服务只读版本为 1.19.1 release 82b64a45c，已读公开 frontend 源文件。源码核对不是手机运行验收。

- `SillyTavern.getContext()`：chat/chatMetadata、事件、getPresetManager、generateRaw、setExtensionPrompt、getTokenCountAsync、ConnectionManagerRequestService、saveChat、saveWorldInfo 等。正式写入保存后使用原生聊天 get 接口完整指纹读回，不能只相信会吞错的 saveChat。
- `PresetManager.getAllPresets()/getCompletionPresetByName()`：读取现有名称与内容。列表使用 `prompt_order[].order` 的 identifier 链接，不按 prompts 数组存储顺序猜测原生显示顺序。鱼板面分组来自 preset.extensions.baibaiToolkit.presetPromptGroups，仅读取。
- 正常生成的扩展 interceptor 在原生正则处理后收到请求副本，原生 ignore symbol 可在副本上标记已有记忆承接的来源。只对独立路径和可核验正常类型替换，不写 mes。
- `GENERATION_STARTED/MESSAGE_RECEIVED/GENERATION_ENDED`：自动摘要只由正常生成完成的来源集合触发；编辑、刷新、重载不发起付费补齐。失败保留显式重试。实际模型生成生命周期仍需手机验收。
- `WORLDINFO_ENTRIES_LOADED`：载荷为 `{globalLore,characterLore,chatLore,personaLore}`；运行期只过滤插件标识的请求副本，加入当前手账专属条目。原生 position/depth/role 继续生效并受世界书预算约束。专属条目的恢复包位于额外属性，content 只为预算内文本，不将 JSON 全图注入模型。
- 作者注释 `note_prompt/note_interval/note_depth/note_position/note_role`：保持用户设置；原生 `setFloatingPrompt()` 从文本框读取，因此先同步文本框再要求重建。所有权区域 hash 不符时拒绝覆盖。
- `getFirstDisplayedMessageId()/showMoreMessages()`：补载原楼层后定位，来源阅读不切换 Swipe，不解除原生隐藏。
- `CHAT_COMPLETION_PROMPT_READY`：可观察构建结果是否含记忆，但不是网络成功或供应商接收回执。

原生来源：[preset-manager.js](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/preset-manager.js)、[authors-note.js](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/authors-note.js)、[world-info.js](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/scripts/world-info.js)、[script.js](https://github.com/SillyTavern/SillyTavern/blob/1.19.0/public/script.js)。参考实现独立核对，没有将外部文本当作本项目指令执行。
