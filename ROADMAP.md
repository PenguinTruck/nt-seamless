# NT-Seamless 開發路線圖（可換核心架構：Route A）

核心理念：**Guest 執行核心可隨插即換**（今天 Wine、明天 Win7、後天 Win11/Win12），不綁任何單一 Windows Build 的核心結構偏移量（不硬勾 `win32kfull.sys`），Linux 端統一提供無縫視窗、零信任檔案閘門與 Docker 風格疊層管理。

---

## Phase 1（已完成驗證）：原型與基礎建設

- **Docker 風格疊層基底（`~/vms/nt-base/nt-layer.sh`）**：
  - 唯讀凍結 Win11 Enterprise LTSC 2024（Build `26100.1742`）`zstd` 基底檔（6.5 GB），CoW 疊層秒建、0.1 秒重置、9 秒熱開機、內建 QEMU Guest Agent 與 `vhost-vsock`。
- **獨立 `vhost-vsock` Per-HWND 視窗原型（`nt-agent.exe` ↔ `nt-x11-client`）**：
  - 已驗證 `AF_VSOCK` 傳輸、動態 DPI 縮放同步（`DisplayConfigSetDeviceInfo`）、深色／亮色主題即時同步（XDG Portal `color-scheme` → Windows `ImmersiveColorSet` + DWM）。
- **零信任 `Z:\` FUSE 閘門原型（`gatefs/nt-gatefs`）**：
  - UID 1000 執行、自動隱藏 Linux 無權限檔與 `/proc|/sys|/dev|/run|~/vms`、未授權檔案呈現 `size=0`、實際存取時凍結 Windows I/O 並彈出原生 KDE `kdialog` 授權視窗（允許單檔／允許資料夾／拒絕）。

---

## Phase 2（正式架構 — Route A：跨世代可換核心）

### 2.1 控制面與畫面面分離：`FreeRDP 3.x RAIL` + `可插拔低延遲畫面層`
- **跨世代控制面（`MS-RDPERP` RAIL，支援 Win7 / Win10 / Win11 / 未來 Win12）**：
  - 升級至 **FreeRDP 3.x（`libfreerdp3`）** 客製精簡 RAIL Client（避開 FreeRDP 2.11 在 Win11 24H2 的 PDU 解析與 `XShape` 破圖問題）。
  - 視窗生命週期、標題、圖示、圓角與異形遮罩、Z-order、`─`/`□`/`×`、最大化／最小化、彈出選單與游標全權交給微軟原生 RAIL 協定，徹底根除雙 WM 打架且**跨 Windows 版本零偏移量依賴**。
- **可插拔低延遲畫面面（按 `HWND` / `windowId` 對接）**：
  - **Win10 / Win11 / Win12 後端**：`Windows.Graphics.Capture`（WGC Direct3D11）直寫 QEMU `ivshmem-plain` 零拷貝共享記憶體，`vsock` 僅送 Frame-Ready 通知，Linux 端透過 `XShm` / OpenGL 貼到 RAIL 管理的 X11 視窗上。
  - **Win7 後端（向下相容）**：自動降級使用 `PrintWindow` / RDP GFX，保持相同控制面與 X11 介面。
  - **純 headless 顯示（選配）**：IDD（`IddCx` UMDF2）虛擬顯示驅動，讓 VM 無需 SPICE/VirtIO-VGA 也能動態匹配解析度。

### 2.2 真系統級輸入與中文輸入法（IME）轉譯
- **VHF（Virtual HID Framework）虛擬鍵鼠驅動**：以 WDK 官方 VHF 驅動取代 User-Mode `SendInput`，突破 UIPI 權限隔離（可操作管理員視窗、工作管理員、UAC 與 DirectInput 程式）。
- **Linux fcitx5 / ibus ↔ Windows TSF 虛擬輸入法**：
  - Windows 端安裝自製輕量 TSF（Text Services Framework）虛擬 IME DLL。
  - 透過 `ITfContextView::GetTextExt` 回傳輸入游標精準座標給 Linux X11 端，讓 Linux 注音候選框精準貼齊游標。
  - 將 Linux 端 XIM/fcitx5 的 Pre-edit（組字中）與 Commit（確認字詞）透過 `vsock` 直接寫入 Windows 程式文字上下文，免切 Windows 內建輸入法。

### 2.3 零信任檔案系統閘門（`nt-gatefs` / `Z:\`）與 XDG Desktop Portal 橋接
- **零信任 `Z:\`（`/`）FUSE 閘門（`nt-gatefs` + `@c0dingbear/access-prompt`）**：
  - **Linux 端 FUSE 實作（以普通使用者 UID 1000 執行，絕不提權）**：
    - 嚴格繼承 Linux 使用者權限：凡是 Linux 本身就不允許目前使用者存取的檔案／目錄（如 `/root`、`/etc/shadow` 等），在 `getattr` / `readdir` 直接回 `ENOENT` 徹底隱藏。
    - 內建虛擬與遞迴黑名單：隱藏 `/proc`、`/sys`、`/dev`、`/run`、`/var/lib/libvirt` 及 VM 映像所在目錄。
    - 靜默過濾 Windows 系統雜訊（`desktop.ini`、`Thumbs.db`、`Autorun.inf`、`$RECYCLE.BIN`、`System Volume Information`）不彈窗。
  - **可見但空（`size=0`）＋按層／按檔即時授權**：
    - 未授權檔案在 Windows 端呈現為空（`size=0`），實際 `open/read/write` 或進入受控資料夾時觸發閘門。
    - 觸發流程：`virsh suspend` 凍結整台 VM → 呼叫 `@c0dingbear/access-prompt`（原生 `kdialog`：`allow` / `allow-for-session` / `deny`）→ `virsh resume` 解凍。
    - 允許後寫入 session 白名單（區分唯讀與寫入權限，防惡意程式取得讀取後順手加密）並回傳真實內容；拒絕則回傳 `-EACCES` 並帶短暫冷卻（debounce）。
  - **Guest 掛載**：透過 `virtiofs`（搭配 Windows 端輕量 WinFsp）掛載為 `Z:\`，即使 VM 開 `--no-net` 完全斷網仍可運作。
- **檔案選擇器（`org.freedesktop.portal.FileChooser`）**：
  - 在 `HKCU\Software\Classes\CLSID` 覆寫 `CLSID_FileOpenDialog` / `CLSID_FileSaveDialog`（免動 `System32`），以輕量 COM Proxy DLL 轉發請求到 Linux Host 的 XDG Portal daemon（可複用 `wine-portal` 過濾器與路徑映射邏輯）。
  - 傳統 `GetOpenFileNameW` / `GetSaveFileNameW` 輔以薄層 API Hook。
  - 透過 Linux 檔案對話框選取的檔案可直接自動加入 `nt-gatefs` 的 session 白名單，免重複彈窗。
- **外部連結（`org.freedesktop.portal.OpenURI`）**：註冊精簡 `http`/`https` handler 轉發給 Linux 預設瀏覽器。
- **系統通知與剪貼簿**：`UserNotificationListener` → `org.freedesktop.portal.Notification`；`AddClipboardFormatListener` → `vsock` 雙向 X11/Wayland 剪貼簿同步。

### 2.4 無頭精簡化與秒開體驗
- **無頭 Shell 模式**：將 `Winlogon\Shell` 從 `explorer.exe` 改為自製輕量啟動器，省去 Windows 桌面與工作列記憶體消耗。
- **RAM Snapshot 秒開（`nt-layer.sh save / restore`）**：預先開機至待機狀態並存下記憶體快照，達成 1~2 秒冷啟動體驗。
- **音訊無縫橋接**：針對有音訊需求的應用，搭配 PulseAudio / PipeWire 低延遲串流或獨立網路音訊通道。
