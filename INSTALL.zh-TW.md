# mac2roon 安裝教學

把 Mac 的 Apple Music 以**無損**播到 **Roon zone**。**不需要 BlackHole**,也不用切換 Mac 的聲音輸出。

---

## 0. 需要準備

- **macOS 14.2 以上**的 Mac(更舊的系統請看最後的[BlackHole 方式](#舊版-macos改用-blackhole))
- 同一個區網內的 **Roon Core**,至少有一個 zone
- **Homebrew**(沒有的話到 https://brew.sh 安裝)

---

## 1. 安裝工具

```sh
xcode-select --install      # 編譯擷取程式用;已經裝過會顯示提示,可忽略
brew install ffmpeg node    # Node 需 20 以上
```

---

## 2. 下載並編譯

```sh
git clone https://github.com/diro/mac2roon.git
cd mac2roon
npm install
npm run build:tap
```

> 之後背景服務會從這個資料夾執行,請放在固定的位置,不要搬走或刪除。

---

## 3. 允許擷取聲音

先在 Apple Music **播一首歌**,再執行:

```sh
npm run probe:tap
```

macOS 問能不能錄製系統音訊時,按**允許**。約 15 秒後會印出結果:

- 有 `"event":"audio"`,而且 `droppedFrames` 是 `0` → 成功。
- `grid` 是 `silent` → 沒有權限。到「系統設定 → 隱私權與安全性 → 螢幕與系統錄音 → 僅系統錄音」,手動加入 `native/build/mac2roon-tap`。

`grid` 顯示 `off-grid` 不影響使用,代表還不是 bit-perfect,見第 7 步。

---

## 4. 啟動

```sh
npm start
```

macOS 問能不能控制「音樂」時,按**允許**(讀取歌名和切歌需要)。看到 `Discovery started` 就可以到 Roon 設定。

---

## 5. 在 Roon 啟用

1. Roon → **設定 → 擴充功能**
2. 找到 **Mac → Roon (Apple Music Bridge)**,按**啟用**
3. 打開它的**設定**:
   - **Roon zone**:要播放的區域
   - **Capture device**:**Apple Music (direct tap)**
   - **Stream mode**:**Follow Apple Music**
4. 在 Apple Music 播歌,幾秒後就會從該 zone 播出,Mac 本機會自動靜音

日常使用:

- **上一首、下一首**可以從 Roon 或播放器(例如 WiiM)操作。
- 聲音大約比 Apple Music **慢 2～3 秒**,這是 Roon 的緩衝。
- 在 Roon 按**停止**後,Roon 會回到它自己的佇列;回 Apple Music 按播放就會恢復。

---

## 6. 開機自動執行(選配)

先在終端機按 Ctrl+C 停掉剛才的程式,再執行:

```sh
ITUNES_COUNTRY=TW ./scripts/install-service.sh
```

裝好後播一首歌確認。從背景執行時,macOS 可能會再問一次權限。

```sh
tail -f /tmp/mac2roon.out /tmp/mac2roon.err   # 看 log
./scripts/uninstall-service.sh                # 移除
```

更新版本:

```sh
git pull && npm install
npm run build:tap                             # 只有 native/ 有更動時才需要
launchctl kickstart -k gui/$(id -u)/com.diro.mac2roon
```

### 選單列開關(選配)

只要 Apple Music 開始播,mac2roon 就會送到 Roon。想自己決定的話,可以加一個選單列圖示:

```sh
npm run menu:install
```

- **點一下**切換:喇叭圖示是送到 Roon,筆電圖示是在這台 Mac 播放。
- **按右鍵**看目前狀態和其他選項。
- 重新開機後會記住你的選擇。不要的話執行 `npm run menu:uninstall`。

---

## 7. Bit-perfect(選配)

擷取程式本身不會改動樣本,關鍵在 Apple Music 送出來的聲音有沒有被改過:

1. **取樣率要一致**:在「音訊 MIDI 設定」把輸出裝置設成和歌曲相同的取樣率,或用 LosslessSwitcher 自動切換。不同時 macOS 會重新取樣。
2. **Music → 設定 → 播放**:開啟**保真壓縮音訊**;關閉**音量平衡**、**音效強化器**和**杜比全景聲**。等化器也要關。
3. **Music 的音量**拉到最大。
4. Roon zone 的 DSP、音量調整都關閉。

播歌時執行 `npm run probe:tap`,`grid` 顯示 `16-bit` 或 `24-bit` 就代表樣本完全沒變。

> MacBook 內建喇叭最高 96 kHz,所以 192 kHz 的歌一定會被重新取樣。

---

## 常見問題

- **zone 沒聲音**:確認 Capture device 是 **Apple Music (direct tap)**,再用 `npm run probe:tap` 檢查。顯示 `silent` 是權限問題,正常則是 Roon 端的問題。
- **log 有 `Stream ended`,但沒有 `stream opened by`**:Roon 沒來拿串流。執行 `npm run diagnose:play`,看你的 Roon 能播哪些來源。
- **沒有歌名**:到「隱私權與安全性 → 自動化」允許控制「音樂」。
- **顯示 Please configure zone / device**:到擴充功能設定把 zone 和裝置都選好。
- **`Port … is in use`**:背景服務正在執行。用 `launchctl bootout gui/$(id -u)/com.diro.mac2roon` 停掉。
- **沒有封面**:預設關閉。可以在擴充功能設定打開 *Per-track artwork* 試試,不一定每個環境都會顯示。

---

## 環境變數(進階)

| 變數 | 預設 | 用途 |
|---|---|---|
| `PORT` | `4747` | HTTP 串流埠 |
| `ADVERTISE_HOST` | 自動偵測區網 IP | 交給 Roon 的網址主機(自動偵測錯誤時手動指定) |
| `LATENCY` | `0`(關閉) | 實驗功能:Roon 最多落後 Apple Music 幾秒(僅 Follow 模式);低於 1 秒曾讓 Roon 中斷串流 |
| `CONTAINER` | 自動 | 限定用 `wav`、`flac` 或 `ogg`;預設會自動試到能播的格式並記住 |
| `ITUNES_COUNTRY` | `US` | 封面備援的 iTunes 商店地區(例如 `TW`) |
| `POLL_MS` | `700` | 讀取 Apple Music 狀態的間隔(毫秒) |
| `LOG_LEVEL` | `info` | `debug` 會印 Roon 協定細節 |

---

## 舊版 macOS:改用 BlackHole

macOS 14.2 以前不能直接擷取,要用 BlackHole 虛擬音效裝置:

```sh
brew install sox blackhole-2ch    # 裝完要重新開機
```

1. 跳過 `build:tap` 和第 3 步。
2. 「系統設定 → 聲音 → 輸出」選 **BlackHole 2ch**。Mac 本機沒聲音是正常的。
3. 在 Roon 的 Capture device 選 **BlackHole 2ch**。
4. 「隱私權與安全性 → 麥克風」要允許,否則可能只錄到靜音。

這個方式會錄到 Mac 的所有聲音,包括通知音。可以用 `npm run test:audio "BlackHole 2ch" 15` 檢查。
