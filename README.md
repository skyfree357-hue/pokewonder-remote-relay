# Pokémon Wonderful 共用遠端服務

這個 Node.js 服務只負責：手機 PWA 靜態頁面、WSS 訊號轉送、短效 TURN 憑證。它不保存寶可夢帳號、不接觸遊戲 Cookie，也不轉送未加密的遊戲畫面。

本機啟動：

```bash
npm ci
npm test
npm start
```

正式環境必須放在 HTTPS/WSS 反向代理後方。環境變數請參考 `.env.example`。服務是無狀態的；使用者專屬網址與手機公鑰保存在各自擴充功能本機，不需要共用資料庫。

TURN 不是訊號服務本身。若要提高行動網路成功率，另行部署 coturn，並讓 `TURN_SECRET` 與 coturn `static-auth-secret` 一致。
