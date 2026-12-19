// English source strings; the window's language (magpie.theme.lang) picks
// zh, zh-TW, ja or de. A string with no entry shows in English.
(function () {
  "use strict"
  var T = {
    "Notify": { zh: "通知", "zh-TW": "通知", ja: "通知", de: "Benachrichtigungen" },
    "Notifications on": { zh: "开启通知", "zh-TW": "開啟通知", ja: "通知をオン", de: "Benachrichtigungen an" },
    "Channels": { zh: "渠道", "zh-TW": "管道", ja: "チャンネル", de: "Kanäle" },
    "Add channel": { zh: "添加渠道", "zh-TW": "新增管道", ja: "チャンネルを追加", de: "Kanal hinzufügen" },
    "No channel yet. Nothing is sent.": { zh: "还没有渠道，不会发送任何推送。", "zh-TW": "還沒有管道，不會發送任何推播。", ja: "チャンネルがありません。何も送信されません。", de: "Noch kein Kanal. Es wird nichts gesendet." },
    "Remove": { zh: "删除", "zh-TW": "刪除", ja: "削除", de: "Entfernen" },
    "Sending": { zh: "发送", "zh-TW": "發送", ja: "送信", de: "Senden" },
    "Incomplete, skipped": { zh: "未填完整，已跳过", "zh-TW": "未填完整，已略過", ja: "未入力のためスキップ", de: "Unvollständig, übersprungen" },
    "When to send": { zh: "何时推送", "zh-TW": "何時推播", ja: "送信する条件", de: "Wann senden" },
    "Only turns longer than (minutes)": { zh: "只推送超过（分钟）的任务", "zh-TW": "只推播超過（分鐘）的任務", ja: "この時間（分）を超えたターンのみ", de: "Nur Durchläufe länger als (Minuten)" },
    "One push per conversation every (seconds)": { zh: "同一会话推送间隔（秒）", "zh-TW": "同一對話推播間隔（秒）", ja: "同じ会話への送信間隔（秒）", de: "Eine Meldung je Unterhaltung alle (Sekunden)" },
    "Turns that end in an error": { zh: "出错结束的任务", "zh-TW": "出錯結束的任務", ja: "エラーで終わったターン", de: "Durchläufe, die mit Fehler enden" },
    "Account needs signing in again": { zh: "账号需要重新登录", "zh-TW": "帳號需要重新登入", ja: "アカウントの再サインインが必要", de: "Konto muss neu angemeldet werden" },
    "Include the start of the reply": { zh: "附上回复开头", "zh-TW": "附上回覆開頭", ja: "返信の冒頭を含める", de: "Anfang der Antwort anhängen" },
    "Max reply text length (chars)": { zh: "回复正文最大字数", "zh-TW": "回覆正文最大字數", ja: "返信テキストの最大文字数", de: "Maximale Antwortlänge (Zeichen)" },
    "Also gateway-key and remote requests": { zh: "也包括网关密钥和远程设备的请求", "zh-TW": "也包括閘道金鑰和遠端裝置的請求", ja: "ゲートウェイキーとリモートのリクエストも対象", de: "Auch Gateway-Key- und Remote-Anfragen" },
    "Only these gateway keys (names or IDs, comma separated)": { zh: "只提醒这些网关密钥（名称或 ID，逗号分隔，留空不限）", "zh-TW": "只提醒這些閘道金鑰（名稱或 ID，逗號分隔，留空不限）", ja: "対象のゲートウェイキー（名前または ID、カンマ区切り）", de: "Nur diese Gateway-Keys (Namen oder IDs, kommagetrennt)" },
    "Channel-only keys (override)": { zh: "仅此渠道限定密钥（留空跟随全局）", "zh-TW": "僅此管道限定金鑰（留空跟隨全域）", ja: "このチャンネル限定キー（空欄は全体設定）", de: "Nur für diesen Kanal (leer: global)" },
    "e.g. my-mac, my-pc": { zh: "例如 my-mac, my-pc", "zh-TW": "例如 my-mac, my-pc", ja: "例: my-mac, my-pc", de: "z.B. my-mac, my-pc" },
    "Only these agents (ids, comma separated)": { zh: "只限这些 agent（id，逗号分隔，留空为全部）", "zh-TW": "只限這些 agent（id，逗號分隔，留空為全部）", ja: "対象 agent（id をカンマ区切り、空欄は全て）", de: "Nur diese Agents (IDs, kommagetrennt, leer: alle)" },
    "Language of the push": { zh: "推送语言", "zh-TW": "推播語言", ja: "通知の言語", de: "Sprache der Meldung" },
    "Save": { zh: "保存", "zh-TW": "儲存", ja: "保存", de: "Speichern" },
    "Saved": { zh: "已保存", "zh-TW": "已儲存", ja: "保存しました", de: "Gespeichert" },
    "Unsaved changes": { zh: "有未保存的更改", "zh-TW": "有未儲存的變更", ja: "未保存の変更があります", de: "Ungespeicherte Änderungen" },
    "Could not save": { zh: "保存失败", "zh-TW": "儲存失敗", ja: "保存できませんでした", de: "Speichern fehlgeschlagen" },
    "Could not read the settings": { zh: "读取设置失败", "zh-TW": "讀取設定失敗", ja: "設定を読み込めませんでした", de: "Einstellungen nicht lesbar" },
    "Topic": { zh: "主题", "zh-TW": "主題", ja: "トピック", de: "Topic" },
    "Server": { zh: "服务器", "zh-TW": "伺服器", ja: "サーバー", de: "Server" },
    "Token": { zh: "令牌", "zh-TW": "權杖", ja: "トークン", de: "Token" },
    "Key": { zh: "密钥", "zh-TW": "金鑰", ja: "キー", de: "Schlüssel" },
    "Secret": { zh: "签名密钥", "zh-TW": "簽名金鑰", ja: "署名シークレット", de: "Secret" },
    "Group": { zh: "分组", "zh-TW": "群組", ja: "グループ", de: "Gruppe" },
    "Sound": { zh: "铃声", "zh-TW": "鈴聲", ja: "サウンド", de: "Ton" },
    "Priority": { zh: "优先级", "zh-TW": "優先順序", ja: "優先度", de: "Priorität" },
    "Chat ID": { zh: "聊天 ID", "zh-TW": "聊天 ID", ja: "チャット ID", de: "Chat-ID" },
    "Webhook URL": { zh: "Webhook 地址", "zh-TW": "Webhook 位址", ja: "Webhook URL", de: "Webhook-URL" },
    "Custom webhook": { zh: "自定义 webhook", "zh-TW": "自訂 webhook", ja: "カスタム webhook", de: "Eigener Webhook" },
    "Server酱": { ja: "Server酱", de: "Server酱" },
    "Feishu": { zh: "飞书", "zh-TW": "飛書", ja: "Feishu", de: "Feishu" },
    "DingTalk": { zh: "钉钉", "zh-TW": "釘釘", ja: "DingTalk", de: "DingTalk" },
    "WeCom": { zh: "企业微信", "zh-TW": "企業微信", ja: "WeCom", de: "WeCom" },
    "QQ Official Bot": { zh: "QQ 官方机器人", "zh-TW": "QQ 官方機器人", ja: "QQ 公式ボット", de: "QQ-Bot (offiziell)" },
    "AppID": { zh: "AppID" },
    "AppSecret": { zh: "AppSecret" },
    "Scene": { zh: "推送场景", "zh-TW": "推播場景", ja: "送信先タイプ", de: "Zieltyp" },
    "QQ Private (C2C)": { zh: "QQ 单聊（私聊）", "zh-TW": "QQ 單聊（私訊）", ja: "QQ 個別チャット", de: "QQ Privat (C2C)" },
    "QQ Group": { zh: "QQ 群聊", "zh-TW": "QQ 群聊", ja: "QQ グループ", de: "QQ Gruppe" },
    "Guild Channel": { zh: "QQ 频道子频道", "zh-TW": "QQ 頻道子頻道", ja: "ギルドチャンネル", de: "Guild-Kanal" },
    "Guild DM": { zh: "QQ 频道私信", "zh-TW": "QQ 頻道私訊", ja: "ギルド DM", de: "Guild-DM" },
    "Target ID (OpenID / Channel ID)": { zh: "目标 ID（OpenID）", "zh-TW": "目標 ID（OpenID）", ja: "宛先 ID（OpenID）", de: "Ziel-ID (OpenID)" },
    "Markdown format": { zh: "Markdown 渲染", "zh-TW": "Markdown 渲染", ja: "Markdown 形式", de: "Markdown-Format" },
    "Bearer Token": { zh: "推送密钥（Bearer Token，可选）", "zh-TW": "推播金鑰（Bearer Token，選填）", ja: "Bearer トークン（任意）", de: "Bearer-Token (optional)" },
    "Sandbox": { zh: "沙箱环境", "zh-TW": "沙箱環境", ja: "サンドボックス", de: "Sandbox" },
    "API Server (optional)": { zh: "API 地址（可选）", "zh-TW": "API 位址（選填）", ja: "API サーバー（任意）", de: "API-Server (optional)" },
    "Advanced options": { zh: "高级选项", "zh-TW": "進階選項", ja: "詳細設定", de: "Erweiterte Optionen" },
    "QR Bind": { zh: "扫码绑定", "zh-TW": "掃碼綁定", ja: "QR 連携", de: "QR koppeln" },
    "Re-bind QR": { zh: "重新扫码", "zh-TW": "重新掃碼", ja: "QR 再連携", de: "Neu koppeln" },
    "Scan with mobile QQ to bind your bot": { zh: "用手机 QQ 扫描二维码，或点击下方链接在浏览器/QQ 中打开完成绑定", "zh-TW": "用手機 QQ 掃描 QR 碼，或點擊下方連結完成綁定", ja: "モバイル QQ で QR をスキャンするかリンクを開いて連携", de: "Mit Mobile-QQ scannen oder Link öffnen" },
    "Open bind link": { zh: "打开官方绑定页", "zh-TW": "開啟官方綁定頁", ja: "公式連携ページを開く", de: "Bind-Link öffnen" },
    "Copy link": { zh: "复制链接", "zh-TW": "複製連結", ja: "リンクをコピー", de: "Link kopieren" },
    "Copied": { zh: "已复制", "zh-TW": "已複製", ja: "コピー済み", de: "Kopiert" },
    "Refresh QR": { zh: "刷新二维码", "zh-TW": "重新整理 QR 碼", ja: "QR を更新", de: "QR aktualisieren" },
    "Cancel": { zh: "取消", "zh-TW": "取消", ja: "キャンセル", de: "Abbrechen" },
    "Waiting for scan…": { zh: "等待手机 QQ 扫码确认…", "zh-TW": "等待手機 QQ 掃碼確認…", ja: "スキャン待機中…", de: "Warte auf Scan…" },
    "QR expired, refreshing…": { zh: "二维码已过期，正在刷新…", "zh-TW": "QR 碼已過期，正在更新…", ja: "QR 期限切れ、更新中…", de: "QR abgelaufen, aktualisiere…" },
    "QR expired. Click Refresh QR.": { zh: "二维码已过期，请点击「刷新二维码」。", "zh-TW": "QR 碼已過期，請點擊「重新整理 QR 碼」。", ja: "QR コードの期限が切れました。「QR を更新」をクリックしてください。", de: "QR-Code abgelaufen. Bitte auf „QR aktualisieren“ klicken." },
    "Failed to start QR login": { zh: "启动扫码绑定失败", "zh-TW": "啟動掃碼綁定失敗", ja: "QR 連携の開始に失敗しました", de: "QR-Anmeldung konnte nicht gestartet werden" },
    "QR login failed": { zh: "扫码绑定失败", "zh-TW": "掃碼綁定失敗", ja: "QR 連携に失敗しました", de: "QR-Anmeldung fehlgeschlagen" },
    "QQ Bot bound! Click Save below to apply.": { zh: "QQ 机器人扫码绑定成功！请点击下方「保存」生效。", "zh-TW": "QQ 機器人掃碼綁定成功！請點擊下方「儲存」生效。", ja: "QQ Bot の連携が完了しました。下の「保存」を押してください。", de: "QQ-Bot gekoppelt! Unten auf Speichern klicken." },
    "Test": { zh: "测试", "zh-TW": "測試", ja: "テスト", de: "Test" },
    "Testing…": { zh: "测试中…", "zh-TW": "測試中…", ja: "テスト中…", de: "Teste…" },
    "Test push sent!": { zh: "测试推送发送成功！", "zh-TW": "測試推播發送成功！", ja: "テスト送信に成功しました！", de: "Testnachricht gesendet!" },
    "Test failed: ": { zh: "测试失败：", "zh-TW": "測試失敗：", ja: "テスト失敗：", de: "Test fehlgeschlagen: " },
    "Plugin service unavailable. Restart Magpie (or container) after updating the plugin, or run node qqbot-login.mjs.": { zh: "未连接到插件本地服务（window.magpie.service 为空）。请重启一次 Magpie 容器让 page.service 生效；若 Magpie 版本较旧，可在容器内执行 node qqbot-login.mjs 扫码。", "zh-TW": "未連線到外掛本機服務。請重啟 Magpie 容器，或在容器內執行 node qqbot-login.mjs 掃碼。", ja: "プラグインサービスに接続できません。Magpie を再起動するか node qqbot-login.mjs を実行してください。", de: "Plugin-Dienst nicht erreichbar. Magpie neu starten oder node qqbot-login.mjs ausführen." }
  }
  var lang = "en"
  var listeners = []
  function t(s) { var e = T[s]; return (e && e[lang]) || s }
  function apply(theme) {
    var l = theme && theme.lang
    lang = l === "zh" || l === "zh-TW" || l === "ja" || l === "de" ? l : "en"
    document.documentElement.lang = lang
    document.title = t("Notify")
    listeners.forEach(function (f) { f() })
  }
  window.NotifyI18n = { t: t, onChange: function (f) { listeners.push(f) } }
  var m = window.magpie
  if (m) {
    apply(m.theme)
    if (m.ready) m.ready.then(apply).catch(function () {})
    if (m.onTheme) m.onTheme(apply)
  }
})()
