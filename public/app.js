(function () {
  'use strict';

  var MAX_CONCURRENT = 10;
  var MAX_UPLOAD_RETRIES = 3; // auto-retry transient failures (network / 5xx) before giving up
  // 卡住偵測的兩個門檻:全部檔案都沒動這麼久 = 連線死了;單一檔案沒動這麼久 = 這一路死了。
  var STALL_ALL_MS = 10000;
  var STALL_ONE_MS = 60000;
  var lastAnyProgressAt = 0; // 任何一個上傳最近一次有位元組送出的時間

  // 慢網路上多檔同時傳,輪不到的那幾路會很久沒進度 — 只要別人還在動就不是斷線,
  // 砍掉重傳只會從 0 開始、更塞 (2026-11-11 實案:9 張只進 2 張)。
  function uploadStalled(now, ownAt, anyAt) {
    if (now - ownAt > STALL_ONE_MS) return true;
    return now - ownAt > STALL_ALL_MS && now - anyAt > STALL_ALL_MS;
  }
  // Files above this go through the chunked route (chunked-upload-kit) so no single
  // request exceeds Cloudflare's 100MB body cap. Smaller files keep the one-shot /upload.
  var CHUNK_THRESHOLD = 64 * 1024 * 1024;
  var CHUNKED_ENDPOINT = '/api/upload/chunked';

  // 在家高速上傳 (2026-11-27): 在家就把檔案走家裡網路送 (CloudPipe 家用入口 https://pokkit.lan.<網域>),
  // 不在家或問不到就照舊走公開網址。取代原本「在家?LAN 高速直傳」的跳頁按鈕。
  // 問法在 /vendor/lan-probe.js (chunked-upload-kit), 結果記在 sessionStorage 5 分鐘。
  var lanBasePromise = null;
  function upBase() {
    if (!window.LanProbe || /^(localhost|127\.|192\.168\.|10\.|172\.)/.test(location.hostname)) return Promise.resolve('');
    if (!lanBasePromise) {
      lanBasePromise = window.LanProbe.probeLan(window.LanProbe.lanBaseFor(location.hostname))
        .then(function (b) { return b || ''; }, function () { return ''; });
    }
    return lanBasePromise;
  }
  // 家裡那條出錯 → 這頁接下來都走公開網址 (分片上傳也會讀到這個「不在家」)
  function dropLan() {
    lanBasePromise = Promise.resolve('');
    var b = window.LanProbe && window.LanProbe.lanBaseFor(location.hostname);
    if (!b) return;
    try { sessionStorage.setItem('lan-probe:' + b, JSON.stringify({ ok: false, until: Date.now() + 300000 })); } catch (_) { /* */ }
  }

  // ── 客戶端黑盒子 ────────────────────────────────────────
  // 手機上「上傳完全沒反應」這種純前端死亡在伺服器 log 完全隱形(2026-09-10
  // 影片實案),把關鍵步驟與 JS 錯誤打回 /api/client-log 讓它可遠端定位。
  function beacon(evt, data) {
    try {
      var x = new XMLHttpRequest();
      x.open('POST', '/api/client-log');
      x.setRequestHeader('Content-Type', 'application/json');
      x.send(JSON.stringify({ evt: evt, data: data, ua: navigator.userAgent.slice(0, 140), t: Date.now() }));
    } catch (_) { /* 黑盒子自己不准出事 */ }
  }
  window.addEventListener('error', function (e) {
    beacon('jserror', { msg: String(e.message), src: String(e.filename || '') + ':' + (e.lineno || 0) });
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    beacon('rejection', { msg: String((r && r.message) || r), code: r && r.code, status: r && r.status });
  });

  // ── DOM ─────────────────────────────────────────────────
  var $storageQuota = document.getElementById('storageQuota');
  var $quotaText = document.getElementById('quotaText');
  var $quotaTier = document.getElementById('quotaTier');
  var $quotaFill = document.getElementById('quotaFill');
  var $upgradeBtn = document.getElementById('upgradeBtn');
  var $userName = document.getElementById('userName');
  var $loginBtn = document.getElementById('loginBtn');
  var $logoutBtn = document.getElementById('logoutBtn');
  var $dropzone = document.getElementById('dropzone');
  var $fileInput = document.getElementById('fileInput');
  var $passwordInput = document.getElementById('passwordInput');
  // 只採用使用者親手輸入的密碼。瀏覽器 / 密碼管理器會把已存的登入密碼自動填進
  // type=password 的欄位(Chrome 無視 autocomplete="off"),2026-11-11 有檔案因此
  // 被上了一把上傳者根本沒選的鎖。見 /vendor/password-intent.js。
  var passwordIntent = window.PokkitPasswordIntent
    ? window.PokkitPasswordIntent.attach($passwordInput)
    // fallback: helper script failed to load — behave exactly as before
    : { value: function () { return $passwordInput.value.trim(); }, reset: function () { $passwordInput.value = ''; } };

  // 密碼在「加入檔案」那一刻就綁到整批的每個檔上,之後上傳只讀檔案身上那份。
  // 舊做法是每個檔開始上傳時才讀欄位、第一個傳完就清空 → 同時最多傳 10 個,
  // 一次傳 25 個只有前 10 個會上鎖,其餘是沒密碼的公開連結。
  function stampUploadPassword(files) {
    var result;
    if (window.PokkitPasswordIntent && window.PokkitPasswordIntent.stampBatch) {
      result = window.PokkitPasswordIntent.stampBatch(files, passwordIntent);
    } else {
      var pw = passwordIntent.value();
      var n = 0;
      for (var i = 0; i < files.length; i++) {
        if (files[i].__password === undefined) { files[i].__password = pw; n++; }
      }
      passwordIntent.reset();
      result = { password: pw, stamped: n };
    }
    if (result.password && result.stamped > 0) {
      toast(window.t ? window.t('Password set for this upload') : 'Password set for this upload');
    }
    return result;
  }

  function uploadPasswordFor(file) {
    return file && typeof file.__password === 'string' ? file.__password : '';
  }

  // 檔案要進哪個資料夾,在加入的這一刻就定案(跟密碼同一個道理):
  // 拖到資料夾卡片上 → 那個資料夾;其他情況 → 當下打開的資料夾。
  // 之後換頁、重試都不會改派。
  function stampUploadAlbum(files, albumId) {
    // 「打開的資料夾」要真的在畫面上才算 — 從資料夾跳去專案頁再上傳,不該還進那個資料夾
    var open = currentAlbumId && !$gallerySection.hidden ? currentAlbumId : '';
    var target = albumId || open;
    for (var i = 0; i < files.length; i++) {
      if (files[i].__albumId === undefined) files[i].__albumId = target;
    }
  }

  function uploadAlbumFor(file) {
    return file && typeof file.__albumId === 'string' ? file.__albumId : '';
  }
  var $expirySelect = document.getElementById('expirySelect');
  var $queueSection = document.getElementById('queueSection');
  var $queueList = document.getElementById('queueList');
  var $fileList = document.getElementById('fileList');
  var $emptyState = document.getElementById('emptyState');
  var $toast = document.getElementById('toast');
  var $dlBar = document.getElementById('dlBar');
  var $dlCount = document.getElementById('dlCount');
  var $dlDownload = document.getElementById('dlDownload');
  var $dlClear = document.getElementById('dlClear');
  var $selectAllFiles = document.getElementById('selectAllFiles');

  // ── Albums/Gallery DOM ──────────────────────────────────
  var $viewTabs = document.getElementById('viewTabs');
  var $filesSection = document.getElementById('filesSection');
  var $albumsSection = document.getElementById('albumsSection');
  var $albumGrid = document.getElementById('albumGrid');
  var $newAlbumBtn = document.getElementById('newAlbumBtn');
  var $gallerySection = document.getElementById('gallerySection');
  var $galleryTitle = document.getElementById('galleryTitle');
  var $photoGrid = document.getElementById('photoGrid');
  var $backToAlbums = document.getElementById('backToAlbums');
  var $lightbox = document.getElementById('lightbox');
  var $lightboxImg = document.getElementById('lightboxImg');
  var $lightboxVideo = document.getElementById('lightboxVideo');
  var $lightboxInfo = document.getElementById('lightboxInfo');
  var $lightboxClose = document.getElementById('lightboxClose');
  var $lightboxPrev = document.getElementById('lightboxPrev');
  var $lightboxNext = document.getElementById('lightboxNext');
  var $lightboxDelete = document.getElementById('lightboxDelete');
  var $lightboxCover = document.getElementById('lightboxCover');
  var $lightboxDownload = document.getElementById('lightboxDownload');
  var $lightboxLocate = document.getElementById('lightboxLocate');
  var $lightboxSendPlottr = document.getElementById('lightboxSendPlottr');
  var $lightboxCounter = document.getElementById('lightboxCounter');
  var $lightboxFilename = document.getElementById('lightboxFilename');
  var $lightboxNotes = document.getElementById('lightboxNotes');
  var $lightboxNotesDisplay = document.getElementById('lightboxNotesDisplay');
  var $lightboxNotesEdit = document.getElementById('lightboxNotesEdit');
  var $lightboxNoteToggle = document.getElementById('lightboxNoteToggle');
  var $galleryCount = document.getElementById('galleryCount');
  var $galleryRename = document.getElementById('galleryRename');
  var $galleryDelete = document.getElementById('galleryDelete');
  var $galleryCleanup = document.getElementById('galleryCleanup');
  var $gallerySelect = document.getElementById('gallerySelect');

  // ── Photos (All) DOM ──────────────────────────────────
  var $photosSection = document.getElementById('photosSection');
  var $allPhotoGrid = document.getElementById('allPhotoGrid');
  var $allPhotosSelect = document.getElementById('allPhotosSelect');

  // ── Videos DOM ──────────────────────────────────────
  var $videosSection = document.getElementById('videosSection');
  var $videoGrid = document.getElementById('videoGrid');
  var $videoSelectToggle = document.getElementById('videoSelectToggle');
  var videoSelectMode = false;

  // ── Thumbnail fade-in ───────────────────────────────
  // Drop the skeleton shimmer + fade a thumbnail in once it loads. `load` and
  // `error` don't bubble, so listen in the capture phase on the grid container —
  // this catches every <img.loading=lazy> no matter which function created it.
  function markThumbLoaded(e) {
    var img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    img.classList.add('loaded');
    var cell = img.closest ? img.closest('.photo-cell') : null;
    if (cell) cell.classList.add('loaded');
  }
  [$photoGrid, $allPhotoGrid, $videoGrid].forEach(function (grid) {
    if (!grid) return;
    grid.addEventListener('load', markThumbLoaded, true);
    grid.addEventListener('error', markThumbLoaded, true); // broken thumb: stop shimmering too
  });

  // Placeholder skeleton cells, shown the instant a tab is opened so the grid
  // shimmers while the list request is still in flight (instead of a blank gap).
  // Cleared once the first page of real data arrives.
  var SKELETON_COUNT = 18;
  function fillGridSkeletons(container) {
    if (!container) return;
    var frag = document.createDocumentFragment();
    for (var i = 0; i < SKELETON_COUNT; i++) {
      var c = document.createElement('div');
      c.className = 'photo-cell skeleton-cell';
      frag.appendChild(c);
    }
    container.appendChild(frag);
  }
  function clearGridSkeletons(container) {
    if (!container) return;
    var nodes = container.querySelectorAll('.skeleton-cell');
    for (var i = 0; i < nodes.length; i++) nodes[i].remove();
  }
  var videoLongPressed = false;

  // ── Theme DOM ──────────────────────────────────────
  var $themeToggle = document.getElementById('themeToggle');
  var $themeLight = document.getElementById('themeLight');
  var $themeDark = document.getElementById('themeDark');
  var $metaThemeColor = document.getElementById('metaThemeColor');

  // ── Selection DOM ─────────────────────────────────────
  var $selectionBar = document.getElementById('selectionBar');
  var $selectionCount = document.getElementById('selectionCount');
  var $selectionMove = document.getElementById('selectionMove');
  var $selectionDownload = document.getElementById('selectionDownload');
  var $selectionSendPlottr = document.getElementById('selectionSendPlottr');
  var $selectionCancel = document.getElementById('selectionCancel');
  var $albumPicker = document.getElementById('albumPicker');
  var $albumPickerOverlay = document.getElementById('albumPickerOverlay');
  var $albumPickerList = document.getElementById('albumPickerList');
  var $albumPickerNew = document.getElementById('albumPickerNew');

  // ── Swipe Mode DOM ──────────────────────────────────────
  var $swipeMode = document.getElementById('swipeMode');
  var $swipeClose = document.getElementById('swipeClose');
  var $swipeProgress = document.getElementById('swipeProgress');
  var $swipeStage = document.getElementById('swipeStage');
  var $swipeCard = document.getElementById('swipeCard');
  var $swipeImg = document.getElementById('swipeImg');
  var $swipeVideo = document.getElementById('swipeVideo');
  var $swipeNext = document.getElementById('swipeNext');
  var $swipeNextImg = document.getElementById('swipeNextImg');
  var $swipeStampKeep = document.getElementById('swipeStampKeep');
  var $swipeStampDelete = document.getElementById('swipeStampDelete');
  var $swipeHint = document.getElementById('swipeHint');
  var $swipeActions = document.getElementById('swipeActions');
  var $swipeBtnDelete = document.getElementById('swipeBtnDelete');
  var $swipeBtnKeep = document.getElementById('swipeBtnKeep');
  var $swipeSummary = document.getElementById('swipeSummary');
  var $swipeSummaryStats = document.getElementById('swipeSummaryStats');
  var $swipeSummaryDone = document.getElementById('swipeSummaryDone');

  // ── State ───────────────────────────────────────────────
  var uploading = 0;
  var pending = [];
  var batchTotal = 0;
  var batchDone = 0;
  var batchFailed = 0;
  var batchBytes = 0;
  var batchStartTime = 0;
  var SUMMARY_THRESHOLD = 20;
  var toastTimer = null;
  var currentTab = 'files';
  var currentAlbumId = null;
  var currentAlbumName = '';
  var galleryPhotos = [];
  var lightboxIndex = -1;
  var processingIds = {};   // id -> true, set of photos/videos still processing
  var processingTimer = null;
  var currentUser = null;
  var selectMode = false;
  var selectedIds = [];
  var allPhotos = [];
  var allPhotosAlbumMap = {};

  // ── Infinite scroll state ──────────────────────────────
  var filesOffset = 0;
  var filesLoading = false;
  var filesHasMore = true;
  var filesScrollLoader = null;
  var FILES_PAGE_SIZE = 30;

  var allPhotosOffset = 0;
  var allPhotosLoading = false;
  var allPhotosHasMore = true;
  var allPhotosScrollLoader = null;
  var ALL_PHOTOS_PAGE_SIZE = 40;

  var galleryOffset = 0;
  var galleryLoading = false;
  var galleryHasMore = true;
  var galleryScrollLoader = null;
  var GALLERY_PAGE_SIZE = 40;

  // ── Theme ──────────────────────────────────────────────
  var STORAGE_THEME_KEY = 'pokkit_theme';

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    if ($metaThemeColor) {
      $metaThemeColor.setAttribute('content', theme === 'light' ? '#ffffff' : '#030303');
    }
    if ($themeLight && $themeDark) {
      $themeLight.classList.toggle('active', theme === 'light');
      $themeDark.classList.toggle('active', theme === 'dark');
    }
    var lmuScript = document.querySelector('script[data-app-id]');
    if (lmuScript) {
      lmuScript.setAttribute('data-theme', theme);
      lmuScript.setAttribute(
        'data-accent',
        theme === 'light' ? '#18181b' : '#ffffff',
      );
    }
  }

  (function initTheme() {
    var saved = localStorage.getItem(STORAGE_THEME_KEY) || 'light';
    applyTheme(saved);
  })();

  if ($themeToggle) {
    $themeToggle.addEventListener('click', function () {
      var current = document.documentElement.dataset.theme || 'light';
      var next = current === 'light' ? 'dark' : 'light';
      localStorage.setItem(STORAGE_THEME_KEY, next);
      applyTheme(next);
    });
  }

  // ── Videos State ──────────────────────────────────────
  var videosData = [];
  var videosOffset = 0;
  var videosLoading = false;
  var videosHasMore = true;
  var videosScrollLoader = null;
  var VIDEOS_PAGE_SIZE = 40;

  // ── Auth (LetMeUse) ───────────────────────────────────
  var STORAGE_TOKEN_KEY = 'pokkit_token';
  var STORAGE_USER_KEY = 'pokkit_user';

  // ── LAN 直傳模式:頁面跑在私網 IP/localhost 上(http://192.168.x.x:4009)。
  // 在家上傳走 CF 要出門繞一圈(實測 341MB:公網 173s vs LAN 3s);此模式下
  // 同 WiFi 直連。登入票證由公網頁的「LAN 高速模式」按鈕經 URL hash 交接
  // (#lanauth=,hash 不上網路不進 log);票證 4h 到期後回公網頁再按一次。
  // 自架模式 (伺服器沒設會員系統時注入這個旗標):沒有會員登入元件,改用金鑰登入。
  var SELF_HOST = !!window.POKKIT_SELFHOST;

  var LAN_MODE = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname);
  if (LAN_MODE) {
    var lanAuthMatch = location.hash.match(/lanauth=([^&]+)/);
    if (lanAuthMatch) {
      try { localStorage.setItem(STORAGE_TOKEN_KEY, decodeURIComponent(lanAuthMatch[1])); } catch (_) { /* */ }
      history.replaceState(null, '', location.pathname + location.search);
    }
  }

  // Decode a JWT's exp (ms) without a library, so the client can tell a dead
  // token from a live one instead of waiting for the server to 401.
  function b64urlDecode(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return atob(s);
  }
  function tokenExpMs(token) {
    try {
      var payload = JSON.parse(b64urlDecode(token.split('.')[1]));
      return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
    } catch (_) { return null; }
  }
  function isTokenExpired(token) {
    var exp = tokenExpMs(token);
    return exp !== null && Date.now() >= exp;
  }

  function getToken() {
    // LAN 模式:票證是公網頁交接來的,SDK 在這個 origin 沒有 session,
    // 絕不能走 SDK 分支(它會把「SDK 無 session」當登出、刪掉我們的票證)。
    if (LAN_MODE) {
      var lanTok = localStorage.getItem(STORAGE_TOKEN_KEY);
      if (lanTok && isTokenExpired(lanTok)) return null;
      return lanTok;
    }
    // Prefer SDK token (freshest — the SDK silently refreshes it)
    if (typeof letmeuse !== 'undefined') {
      var sdkToken = letmeuse.getToken();
      if (sdkToken && !isTokenExpired(sdkToken)) {
        localStorage.setItem(STORAGE_TOKEN_KEY, sdkToken);
        return sdkToken;
      }
      // SDK still initializing = the silent refresh hasn't landed yet. No live
      // token to hand out, but that's NOT "logged out" — and never give callers
      // the stale one (an expired token on the wire is what caused the bogus
      // "Session expired" on every return visit).
      if (!letmeuse.ready) return null;
      // SDK finished init with no live token = definitively logged out
      localStorage.removeItem(STORAGE_TOKEN_KEY);
      return null;
    }
    // Fallback to our cached copy — but never hand back a known-expired token
    // (that's what caused the "still looks logged in" limbo).
    var cached = localStorage.getItem(STORAGE_TOKEN_KEY);
    if (cached && isTokenExpired(cached)) return null;
    return cached;
  }

  // True while the SDK is mid-init (refresh token being exchanged). During this
  // window a 401 means "new token not ready yet", not "session dead".
  function sdkBusy() {
    return typeof letmeuse !== 'undefined' && !letmeuse.ready;
  }

  function saveAuthLocally(user) {
    if (user) {
      localStorage.setItem(STORAGE_USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(STORAGE_USER_KEY);
      localStorage.removeItem(STORAGE_TOKEN_KEY);
    }
  }

  function loadCachedUser() {
    try {
      var data = localStorage.getItem(STORAGE_USER_KEY);
      return data ? JSON.parse(data) : null;
    } catch (_) { return null; }
  }

  function setAuthHeader(xhr) {
    var token = getToken();
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
  }

  function updateAuthUI() {
    var name = currentUser ? (currentUser.name || currentUser.email || '') : '';
    var loggedIn = !!currentUser;
    // Sidebar + landing nav (same state, two places)
    var unLanding = document.getElementById('userNameLanding');
    var loginL = document.getElementById('loginBtnLanding');
    var logoutL = document.getElementById('logoutBtnLanding');
    $userName.textContent = name;
    if (unLanding) unLanding.textContent = name;
    $loginBtn.hidden = loggedIn;
    $logoutBtn.hidden = !loggedIn;
    if (loginL) loginL.hidden = loggedIn;
    if (logoutL) logoutL.hidden = !loggedIn;
    // 未登入不顯示「Dashboard →」後台入口(點了也進不去,只會誤導)
    var enterDash = document.getElementById('enterDashboardBtn');
    if (enterDash) enterDash.hidden = !loggedIn;
    // 訪客快傳:免登入可傳,每天 10 部,最多留 24 小時(server 端也會鉗制)。
    $dropzone.style.display = '';
    document.getElementById('uploadOptions').style.display = '';
    var gn = document.getElementById('guestNotice');
    if (gn) gn.hidden = loggedIn;
    document.body.classList.toggle('is-guest', !loggedIn);
    if (!loggedIn) $storageQuota.hidden = true;
    var expSel = document.getElementById('expirySelect');
    if (expSel) {
      // 長效選項對訪客保留但鎖住,讓人看得到「登入才有」
      var lockedForGuest = { forever: 'Never', '7d': '7 days', '30d': '30 days' };
      for (var ei = 0; ei < expSel.options.length; ei++) {
        var opt = expSel.options[ei];
        var base = lockedForGuest[opt.value];
        if (!base) continue;
        var baseLabel = window.t ? window.t(base) : base;
        var signUp = window.t ? window.t('Sign up to choose') : 'Sign up to choose';
        opt.disabled = !loggedIn;
        opt.textContent = loggedIn ? baseLabel : baseLabel + ' (' + signUp + ')';
      }
      if (!loggedIn && lockedForGuest[expSel.value]) expSel.value = '1d';
      if (loggedIn && !expSel.dataset.memberDefault) {
        expSel.value = 'forever';
        expSel.dataset.memberDefault = '1';
      }
      if (!loggedIn) delete expSel.dataset.memberDefault;
    }
  }

  // 所有「請登入」都走這裡。代管版開會員登入視窗;自架版輸入金鑰。
  function startLogin(quiet) {
    if (SELF_HOST) { keyLogin(); return; }
    if (typeof letmeuse !== 'undefined') { letmeuse.login(); return; }
    if (!quiet) toast('Login service loading...');
  }

  // 自架:貼上管理金鑰或專案金鑰。先向伺服器確認這把金鑰有效才存起來。
  function keyLogin() {
    var title = window.t ? window.t('Log in with your key') : 'Log in with your key';
    promptDialog(title, { okLabel: window.t ? window.t('Log in') : 'Log in' }).then(function (key) {
      key = key && key.trim();
      if (!key) return;
      var xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/me');
      xhr.setRequestHeader('Authorization', 'Bearer ' + key);
      xhr.addEventListener('load', function () {
        if (xhr.status !== 200) {
          toast(window.t ? window.t('That key was not accepted') : 'That key was not accepted', true);
          return;
        }
        localStorage.setItem(STORAGE_TOKEN_KEY, key);
        reconcileAuth();
      });
      xhr.addEventListener('error', function () { toast('Network error', true); });
      xhr.send();
    });
  }

  $loginBtn.addEventListener('click', function () { startLogin(); });

  // Single source of "you are logged out": clears state, cache, admin nav, AND
  // resets the view back to the landing page. Used by the logout button and by
  // every 401 handler, so stale logged-in content never lingers on screen.
  function applyLoggedOut() {
    var wasSignedIn = !!currentUser;
    currentUser = null;
    saveAuthLocally(null);
    disconnectEvents();
    updateAuthUI();
    var nav = document.getElementById('projectsNav');
    if (nav) nav.hidden = true;
    loadFiles();          // re-renders the "Login to manage files" empty state
    // 本來就沒登入的訪客不用換頁:開機檢查也會走到這裡,換頁就是畫面亂跳的元兇,
    // 而且會把正在看方案頁的人踢回首頁。例外是他人正在只有登入才能看的分頁上
    // (token 過期或無效,/api/me 回 401):那一頁不能留。
    if (!wasSignedIn && !isPrivateRoute(routeFromPath())) return;
    setMode(false);       // leave dashboard mode → show the landing front door
    setActiveSide(null);
    toggleUploadZone(true); // 後台的帳號頁會藏上傳區,回首頁一定要放回來
    if (window.history && history.pushState && location.pathname !== '/') {
      history.pushState({}, '', '/');
    }
    switchTab('files');
  }

  $logoutBtn.addEventListener('click', function () {
    if (typeof letmeuse !== 'undefined') {
      letmeuse.logout();
    }
    applyLoggedOut();
    toast('Logged out');
  });

  function waitForLetMeUse() {
    return new Promise(function (resolve) {
      if (typeof letmeuse !== 'undefined') { resolve(); return; }
      var check = setInterval(function () {
        if (typeof letmeuse !== 'undefined') { clearInterval(check); resolve(); }
      }, 100);
      setTimeout(function () { clearInterval(check); resolve(); }, 5000);
    });
  }

  // ── Custom confirm (取代原生 confirm — 樣式統一, 文案可 i18n) ──
  var _confirmResolve = null;
  function confirmDialog(message, opts) {
    opts = opts || {};
    var modal = document.getElementById('confirmModal');
    if (!modal) return Promise.resolve(window.confirm(message)); // 極端保底
    document.getElementById('confirmMsg').textContent = message;
    var okBtn = document.getElementById('confirmOk');
    okBtn.textContent = opts.okLabel || (window.t ? window.t('Delete') : 'Delete');
    okBtn.className = opts.danger === false ? 'btn btn-upgrade' : 'btn btn-danger';
    modal.hidden = false;
    okBtn.focus();
    return new Promise(function (resolve) { _confirmResolve = resolve; });
  }
  (function bindConfirmModal() {
    var modal = document.getElementById('confirmModal');
    if (!modal) return;
    function settle(v) {
      modal.hidden = true;
      var r = _confirmResolve; _confirmResolve = null;
      if (r) r(v);
    }
    document.getElementById('confirmOk').addEventListener('click', function () { settle(true); });
    document.getElementById('confirmCancel').addEventListener('click', function () { settle(false); });
    modal.addEventListener('click', function (e) { if (e.target === modal) settle(false); });
    document.addEventListener('keydown', function (e) { if (!modal.hidden && e.key === 'Escape') settle(false); });
  })();

  // ── Custom prompt / choose (取代原生 prompt) ──
  // 原生視窗在手機上又小又突兀,按鈕文字也沒辦法翻譯。promptDialog 問一行字,
  // chooseDialog 從清單挑一個;取消都回 null。
  var _promptSettle = null;
  function openPrompt(title, setup) {
    var modal = document.getElementById('promptModal');
    if (_promptSettle) _promptSettle(null); // 一次只開一個
    document.getElementById('promptTitle').textContent = title;
    var input = document.getElementById('promptInput');
    var choices = document.getElementById('promptChoices');
    var ok = document.getElementById('promptOk');
    choices.innerHTML = '';
    setup(input, choices, ok);
    modal.hidden = false;
    return new Promise(function (resolve) {
      _promptSettle = function (value) {
        _promptSettle = null;
        modal.hidden = true;
        resolve(value);
      };
    });
  }
  function promptDialog(title, opts) {
    opts = opts || {};
    if (!document.getElementById('promptModal')) return Promise.resolve(window.prompt(title, opts.value || '')); // 極端保底
    return openPrompt(title, function (input, choices, ok) {
      choices.hidden = true;
      input.hidden = false;
      input.value = opts.value || '';
      input.readOnly = !!opts.readOnly;
      ok.hidden = false;
      ok.textContent = opts.okLabel || (window.t ? window.t('OK') : 'OK');
      setTimeout(function () { input.focus(); input.select(); }, 0);
    });
  }
  function chooseDialog(title, labels) {
    if (!document.getElementById('promptModal')) return Promise.resolve(null);
    return openPrompt(title, function (input, choices, ok) {
      input.hidden = true;
      ok.hidden = true;
      choices.hidden = false;
      labels.forEach(function (label, index) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'prompt-choice';
        b.textContent = label;
        b.addEventListener('click', function () { if (_promptSettle) _promptSettle(index); });
        choices.appendChild(b);
      });
      setTimeout(function () { if (choices.firstChild) choices.firstChild.focus(); }, 0);
    });
  }
  (function bindPromptModal() {
    var modal = document.getElementById('promptModal');
    if (!modal) return;
    function cancel() { if (_promptSettle) _promptSettle(null); }
    document.getElementById('promptForm').addEventListener('submit', function (e) {
      e.preventDefault();
      if (_promptSettle) _promptSettle(document.getElementById('promptInput').value);
    });
    document.getElementById('promptCancel').addEventListener('click', cancel);
    modal.addEventListener('click', function (e) { if (e.target === modal) cancel(); });
    document.addEventListener('keydown', function (e) { if (!modal.hidden && e.key === 'Escape') cancel(); });
  })();

  // ── Helpers ─────────────────────────────────────────────
  function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = Math.floor(Math.log(bytes) / Math.log(1024));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function formatDate(ts) {
    var d = new Date(typeof ts === 'number' ? ts : ts);
    var p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function getExt(mime) {
    if (!mime) return 'file';
    if (mime.startsWith('image/')) return 'img';
    if (mime.startsWith('video/')) return 'vid';
    if (mime.startsWith('audio/')) return 'aud';
    if (mime.includes('pdf')) return 'pdf';
    if (mime.includes('zip') || mime.includes('tar') || mime.includes('gz') || mime.includes('rar')) return 'zip';
    if (mime.includes('json')) return 'json';
    if (mime.includes('text') || mime.includes('xml')) return 'txt';
    return 'file';
  }

  function formatDuration(seconds) {
    if (!seconds || seconds <= 0) return '';
    var m = Math.floor(seconds / 60);
    var s = seconds % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function isVideoEntry(entry) {
    return entry.media_type === 'video' ||
      (entry.mime && entry.mime.startsWith('video/'));
  }

  // ── Toast ───────────────────────────────────────────────
  function toast(msg, isError) {
    $toast.textContent = window.t ? window.t(msg) : msg;
    $toast.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      $toast.className = 'toast';
    }, 2500);
  }

  // ── Clipboard ───────────────────────────────────────────
  function copyUrl(url) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () {
        toast('Copied!');
      }).catch(function () { fallbackCopy(url); });
    } else {
      fallbackCopy(url);
    }
  }

  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('Copied!');
    } catch (_) {
      toast('Copy failed', true);
    }
    document.body.removeChild(ta);
  }

  // ── Multi-select download (Files tab) ──────────────────
  var selectedFiles = {}; // id -> filename

  function updateSelectionBar() {
    var ids = Object.keys(selectedFiles);
    if (!$dlBar) return;
    if (ids.length > 0) {
      $dlBar.hidden = false;
      $dlCount.textContent = ids.length + ' selected';
    } else {
      $dlBar.hidden = true;
    }
    // keep the "select all" box in sync with what's visible
    if ($selectAllFiles) {
      var boxes = $fileList ? $fileList.querySelectorAll('.file-checkbox') : [];
      var allChecked = boxes.length > 0;
      for (var i = 0; i < boxes.length; i++) { if (!boxes[i].checked) { allChecked = false; break; } }
      $selectAllFiles.checked = allChecked;
    }
  }

  function clearSelection() {
    selectedFiles = {};
    if ($fileList) {
      var boxes = $fileList.querySelectorAll('.file-checkbox');
      for (var i = 0; i < boxes.length; i++) { boxes[i].checked = false; }
    }
    if ($videoGrid) {
      var vcells = $videoGrid.querySelectorAll('.photo-cell');
      for (var k = 0; k < vcells.length; k++) {
        vcells[k].classList.remove('selected');
        var cb = vcells[k].querySelector('.cell-checkbox');
        if (cb) cb.checked = false;
      }
    }
    if ($selectAllFiles) $selectAllFiles.checked = false;
    updateSelectionBar();
  }

  function setVideoSelectMode(on) {
    videoSelectMode = on;
    if ($videoGrid) $videoGrid.classList.toggle('select-mode', on);
    if ($videoSelectToggle) $videoSelectToggle.textContent = on ? 'Done' : 'Select';
    if (!on) clearSelection();
  }

  // 下載一律先拿一分鐘的下載憑證,直接打下載網址拿不到檔案
  function triggerDownload(id, filename) {
    apiRequest('POST', '/api/files/' + encodeURIComponent(id) + '/download-ticket', {}, function (r) {
      if (r && r.url) startDownload(r.url, filename);
    });
  }

  function startDownload(url, filename) {
    var a = document.createElement('a');
    a.href = url;
    a.setAttribute('download', filename || '');
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { if (a.parentNode) document.body.removeChild(a); }, 2000);
  }

  function downloadSelected() {
    var ids = Object.keys(selectedFiles);
    if (!ids.length) return;
    toast('Downloading ' + ids.length + ' file' + (ids.length === 1 ? '' : 's') + '…');
    // Stagger so the browser doesn't drop/block rapid-fire downloads
    ids.forEach(function (id, i) {
      var name = selectedFiles[id];
      setTimeout(function () { triggerDownload(id, name); }, i * 600);
    });
  }

  if ($dlDownload) $dlDownload.addEventListener('click', downloadSelected);
  if ($dlClear) $dlClear.addEventListener('click', clearSelection);
  if ($videoSelectToggle) {
    $videoSelectToggle.addEventListener('click', function () {
      setVideoSelectMode(!videoSelectMode);
    });
  }

  // Long-press a video cell to enter select mode (parity with Photos)
  if ($videoGrid) {
    var videoLongPressTimer = null;
    $videoGrid.addEventListener('pointerdown', function (e) {
      var cell = e.target.closest('.photo-cell');
      if (!cell) return;
      videoLongPressed = false;
      videoLongPressTimer = setTimeout(function () {
        videoLongPressed = true;
        if (!videoSelectMode) setVideoSelectMode(true);
        var cb = cell.querySelector('.cell-checkbox');
        if (cb && !cb.checked) { cb.checked = true; cb.dispatchEvent(new Event('change')); }
      }, 500);
    });
    var cancelVideoLongPress = function () { clearTimeout(videoLongPressTimer); };
    $videoGrid.addEventListener('pointerup', cancelVideoLongPress);
    $videoGrid.addEventListener('pointerleave', cancelVideoLongPress);
    $videoGrid.addEventListener('pointermove', cancelVideoLongPress);
  }
  if ($selectAllFiles) {
    $selectAllFiles.addEventListener('change', function () {
      var boxes = $fileList ? $fileList.querySelectorAll('.file-checkbox') : [];
      for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        box.checked = $selectAllFiles.checked;
        var row = box.closest('.file-row');
        var id = row ? row.dataset.id : null;
        if (!id) continue;
        if (box.checked) { selectedFiles[id] = box.dataset.filename || ''; }
        else { delete selectedFiles[id]; }
      }
      updateSelectionBar();
    });
  }

  // ── 送去拍吧 (plottr) ─────
  // 影片已經在 pokkit 就別下載再上傳: 帶 id 跳到 plottr, 由 plottr 後端從同機的 pokkit
  // 直接拉原檔 (plottr 那邊 #pokkit=ids 會開匯入視窗預選這些片)。
  var PLOTTR_URL = 'https://plottr.isnowfriend.com';
  var PLOTTR_MAX_SEND = 20;
  function sendToPlottr(ids) {
    var vids = ids.filter(function (id) {
      var p = findPhotoById(id);
      return p && isVideoEntry(p);
    });
    if (!vids.length) { toast(window.t ? window.t('Pick at least one video') : 'Pick at least one video', true); return; }
    if (vids.length > PLOTTR_MAX_SEND) { toast(window.t ? window.t('Max 20 videos at a time') : 'Max 20 videos at a time', true); return; }
    window.open(PLOTTR_URL + '/#pokkit=' + vids.map(encodeURIComponent).join(','), '_blank', 'noopener');
  }
  function findPhotoById(id) {
    var i;
    for (i = 0; i < galleryPhotos.length; i++) if (galleryPhotos[i].id === id) return galleryPhotos[i];
    for (i = 0; i < allPhotos.length; i++) if (allPhotos[i].id === id) return allPhotos[i];
    return null;
  }
  if ($lightboxSendPlottr) {
    $lightboxSendPlottr.addEventListener('click', function () {
      if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
      sendToPlottr([lbList()[lightboxIndex].id]);
    });
  }
  if ($selectionSendPlottr) {
    $selectionSendPlottr.addEventListener('click', function () { sendToPlottr(selectedIds.slice()); });
  }

  // ── Host-local file locating (server machine only) ─────
  function isLocalhost() {
    var h = window.location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '';
  }

  function revealFile(id, btn) {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/files/' + id + '/reveal');
    setAuthHeader(xhr);
    if (btn) btn.disabled = true;
    xhr.addEventListener('load', function () {
      if (btn) btn.disabled = false;
      toast(xhr.status === 200 ? 'Opened in file manager' : 'Locate failed (host only)', xhr.status !== 200);
    });
    xhr.addEventListener('error', function () {
      if (btn) btn.disabled = false;
      toast('Locate failed', true);
    });
    xhr.send();
  }

  function copyLocalPath(id) {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/files/' + id + '/local-path');
    setAuthHeader(xhr);
    xhr.addEventListener('load', function () {
      if (xhr.status === 200) {
        try {
          var data = JSON.parse(xhr.responseText);
          if (data && data.path) { copyUrl(data.path); return; }
        } catch (_) {}
        toast('Copy path failed', true);
      } else {
        toast('Path unavailable (host only)', true);
      }
    });
    xhr.addEventListener('error', function () { toast('Copy path failed', true); });
    xhr.send();
  }

  // ── Drop Zone Events ───────────────────────────────────
  var $lpUploadBtn = document.getElementById('lpUploadBtn');
  if ($lpUploadBtn) {
    $lpUploadBtn.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
      $fileInput.click();
    });
  }

  $dropzone.addEventListener('click', function () {
    $fileInput.click();
  });

  $dropzone.addEventListener('keydown', function (e) {
    if (e.target !== $dropzone) return; // 上傳區裡的按鈕 (拍照) 自己處理 Enter
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      $fileInput.click();
    }
  });

  $fileInput.addEventListener('change', function () {
    if ($fileInput.files.length > 0) {
      handleFiles($fileInput.files);
      $fileInput.value = '';
    }
  });

  // ── Camera ─────────────────────────────────────────────
  // 在網頁裡開相機,拍一張就傳一張 (跟拖檔案進來一樣,傳到目前所在的資料夾)。
  // 瀏覽器不給用相機 (舊瀏覽器、非 https、使用者拒絕) 就改用系統相機:
  // 一樣拍完就傳,只是一次一張。
  var cameraStream = null;
  var cameraDeviceId = null;
  var cameraShots = 0;
  var cameraBlocked = false;
  var $cameraModal = document.getElementById('cameraModal');
  var $cameraVideo = document.getElementById('cameraVideo');
  var $cameraInput = document.getElementById('cameraInput');
  var $cameraSave = document.getElementById('cameraSave');
  var cameraSaveUrl = null;

  function canUseInPageCamera(nav) {
    return !!(nav && nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function');
  }

  // 帶序號:同一秒連拍的兩張不能同名
  function cameraFileName(date, n) {
    var two = function (v) { return (v < 10 ? '0' : '') + v; };
    return 'photo-' + date.getFullYear() + two(date.getMonth() + 1) + two(date.getDate()) +
      '-' + two(date.getHours()) + two(date.getMinutes()) + two(date.getSeconds()) + '-' + n + '.jpg';
  }

  function stopCameraStream(stream) {
    if (!stream) return;
    stream.getTracks().forEach(function (track) { track.stop(); });
  }

  // 剛拍的那張除了傳上去,也能存回自己的裝置。只留最新一張,上一張佔的記憶體還回去。
  function offerCameraDownload(file) {
    if (cameraSaveUrl) URL.revokeObjectURL(cameraSaveUrl);
    cameraSaveUrl = URL.createObjectURL(file);
    $cameraSave.href = cameraSaveUrl;
    $cameraSave.download = file.name;
    $cameraSave.hidden = false;
  }

  function clearCameraDownload() {
    if (cameraSaveUrl) URL.revokeObjectURL(cameraSaveUrl);
    cameraSaveUrl = null;
    $cameraSave.hidden = true;
    $cameraSave.removeAttribute('href');
  }

  function renderCameraCount() {
    var text = window.t ? window.t('Taken: {n}') : 'Taken: {n}';
    document.getElementById('cameraCount').textContent = cameraShots > 0 ? text.replace('{n}', cameraShots) : '';
  }

  // 選鏡頭時不帶解析度。帶了的話瀏覽器會挑「規格最接近」的那顆,在多鏡頭的手機、
  // 有紅外線或虛擬鏡頭的電腦上,挑到的可能是一顆沒有畫面的 (2026-11-13:打得開但全黑)。
  function cameraConstraints(deviceId) {
    return {
      audio: false,
      video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }
    };
  }

  // 換鏡頭:裝置上每一顆輪過一遍。只有一顆就沒得換。
  function nextCameraId(devices, currentId) {
    var ids = devices
      .filter(function (d) { return d.kind === 'videoinput' && d.deviceId; })
      .map(function (d) { return d.deviceId; });
    if (ids.length < 2) return null;
    return ids[(ids.indexOf(currentId) + 1) % ids.length];
  }

  // RGBA 像素幾乎全黑 (感光雜訊也算) = 這顆鏡頭沒在給畫面
  function isBlackFrame(pixels) {
    var sum = 0;
    var n = 0;
    for (var i = 0; i + 2 < pixels.length; i += 4) {
      sum += pixels[i] + pixels[i + 1] + pixels[i + 2];
      n += 3;
    }
    return n === 0 || sum / n < 4;
  }

  function cameraLooksBlack() {
    if (!$cameraVideo.videoWidth) return true;
    try {
      var canvas = document.createElement('canvas');
      canvas.width = 32;
      canvas.height = 18;
      var ctx = canvas.getContext('2d');
      ctx.drawImage($cameraVideo, 0, 0, 32, 18);
      return isBlackFrame(ctx.getImageData(0, 0, 32, 18).data);
    } catch (_) {
      return false; // 讀不到像素就不亂下結論
    }
  }

  function setCameraHint(msg) {
    document.getElementById('cameraHint').textContent = msg ? (window.t ? window.t(msg) : msg) : '';
  }

  // 開了兩秒還是黑的:先把解析度降回一般的再看一次 (有的鏡頭給不出高解析度的畫面),
  // 還是黑就請使用者換一顆。
  function watchForBlackCamera(stream, track, retried) {
    setTimeout(function () {
      if (cameraStream !== stream || $cameraModal.hidden) return;
      if (!cameraLooksBlack()) { setCameraHint(''); return; }
      if (!retried && track.applyConstraints) {
        track.applyConstraints({ width: { ideal: 1280 }, height: { ideal: 720 } }).catch(function () { /* 降不了就算了 */ });
        watchForBlackCamera(stream, track, true);
        return;
      }
      setCameraHint('No picture from this camera. Try Flip.');
    }, 2000);
  }

  function startCameraStream(deviceId) {
    stopCameraStream(cameraStream);
    cameraStream = null;
    setCameraHint('');
    return navigator.mediaDevices.getUserMedia(cameraConstraints(deviceId)).then(function (stream) {
      // 等使用者按「允許」的期間視窗可能已經被關掉
      if ($cameraModal.hidden) { stopCameraStream(stream); return; }
      cameraStream = stream;
      var track = stream.getVideoTracks()[0];
      var settings = track.getSettings ? track.getSettings() : {};
      cameraDeviceId = settings.deviceId || deviceId || null;
      // 鏡頭選定之後才跟它要高解析度;要不到就維持原樣
      if (track.applyConstraints) {
        track.applyConstraints({ width: { ideal: 3840 }, height: { ideal: 2160 } }).catch(function () { /* 維持原樣 */ });
      }
      $cameraVideo.srcObject = stream;
      watchForBlackCamera(stream, track, false);
      return $cameraVideo.play().catch(function () { /* autoplay 屬性會接手 */ });
    });
  }

  function closeCamera() {
    stopCameraStream(cameraStream);
    cameraStream = null;
    $cameraVideo.srcObject = null;
    $cameraModal.hidden = true;
    clearCameraDownload();
  }

  function openCamera() {
    if (cameraBlocked || !canUseInPageCamera(navigator)) { $cameraInput.click(); return; }
    cameraShots = 0;
    renderCameraCount();
    $cameraModal.hidden = false;
    startCameraStream().catch(function () {
      // 被拒絕或沒有鏡頭:之後按拍照就直接用系統相機
      cameraBlocked = true;
      closeCamera();
      toast('Camera unavailable here. Tap again to use the phone camera.', true);
    });
  }

  function shootCamera() {
    if (!cameraStream || !$cameraVideo.videoWidth) return;
    var canvas = document.createElement('canvas');
    canvas.width = $cameraVideo.videoWidth;
    canvas.height = $cameraVideo.videoHeight;
    canvas.getContext('2d').drawImage($cameraVideo, 0, 0);
    canvas.toBlob(function (blob) {
      if (!blob) { toast('Could not take the photo', true); return; }
      cameraShots += 1;
      var file = new File([blob], cameraFileName(new Date(), cameraShots), { type: 'image/jpeg', lastModified: Date.now() });
      handleFiles([file]);
      offerCameraDownload(file);
      renderCameraCount();
    }, 'image/jpeg', 0.92);
    $cameraVideo.classList.add('shot');
    setTimeout(function () { $cameraVideo.classList.remove('shot'); }, 120);
  }

  function flipCamera() {
    navigator.mediaDevices.enumerateDevices().then(function (devices) {
      var next = nextCameraId(devices, cameraDeviceId);
      if (!next) { toast('No other camera on this device', true); return; }
      return startCameraStream(next);
    }).catch(function () { toast('Could not switch camera', true); });
  }

  document.getElementById('cameraBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    openCamera();
  });
  document.getElementById('cameraShutter').addEventListener('click', shootCamera);
  document.getElementById('cameraFlip').addEventListener('click', flipCamera);
  document.getElementById('cameraClose').addEventListener('click', closeCamera);
  $cameraModal.addEventListener('click', function (e) { if (e.target === $cameraModal) closeCamera(); });
  document.addEventListener('keydown', function (e) {
    if (!$cameraModal.hidden && e.key === 'Escape') closeCamera();
  });
  window.addEventListener('pagehide', closeCamera);
  $cameraInput.addEventListener('click', function (e) { e.stopPropagation(); });
  $cameraInput.addEventListener('change', function () {
    if ($cameraInput.files.length > 0) {
      handleFiles($cameraInput.files);
      $cameraInput.value = '';
    }
  });

  $dropzone.addEventListener('dragover', function (e) {
    e.preventDefault();
    $dropzone.classList.add('dragover');
  });

  $dropzone.addEventListener('dragleave', function () {
    $dropzone.classList.remove('dragover');
  });

  $dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    $dropzone.classList.remove('dragover');
    handleDrop(e.dataTransfer);
  });

  document.addEventListener('dragover', function (e) { e.preventDefault(); });
  document.addEventListener('drop', function (e) { e.preventDefault(); });

  // ── 拖檔案到資料夾卡片 ────────────────────────────────
  // 從頁面裡拖出來的東西(例如自己的縮圖)在 Chrome 也會帶 Files,不能當成上傳。
  var pageDragActive = false;
  // 被拖的那個元素若在拖曳途中被移出頁面(上傳完成會重畫照片牆),dragend 不會冒泡到
  // document,旗標就卡住、之後拖檔案到卡片都沒反應 — 所以直接掛在元素上,再加兩道保底。
  function endPageDrag() { pageDragActive = false; }
  document.addEventListener('dragstart', function (e) {
    pageDragActive = true;
    if (e.target && e.target.addEventListener) e.target.addEventListener('dragend', endPageDrag, { once: true });
  });
  document.addEventListener('dragend', endPageDrag);
  document.addEventListener('drop', endPageDrag);
  document.addEventListener('pointerdown', endPageDrag, true);

  function isFileDrag(e) {
    if (pageDragActive || !e.dataTransfer || !e.dataTransfer.types) return false;
    return Array.prototype.indexOf.call(e.dataTransfer.types, 'Files') !== -1;
  }

  function makeAlbumDropTarget(card, album) {
    card.addEventListener('dragover', function (e) {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      card.classList.add('dragover');
    });
    card.addEventListener('dragleave', function (e) {
      if (e.relatedTarget && card.contains(e.relatedTarget)) return;
      card.classList.remove('dragover');
    });
    card.addEventListener('drop', function (e) {
      card.classList.remove('dragover');
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.stopPropagation();
      handleDrop(e.dataTransfer, album.id);
    });
  }

  // 人在資料夾裡時,上方上傳區寫明會傳進哪個資料夾
  function syncDropTarget() {
    var el = document.getElementById('dropTarget');
    if (!el) return;
    var inAlbum = !!currentAlbumId && !$gallerySection.hidden;
    el.hidden = !inAlbum;
    el.textContent = inAlbum ? (window.t ? window.t('Uploads go into') : 'Uploads go into') + '\u300c' + currentAlbumName + '\u300d' : '';
  }

  // ── Folder Reading ─────────────────────────────────────
  var MEDIA_EXTS = /\.(jpe?g|png|webp|heic|heif|avif|gif|mp4|mov|avi|webm|mkv|m4v|3gp)$/i;

  function readEntriesRecursive(entry, topLevel) {
    return new Promise(function (resolve) {
      if (entry.isFile) {
        entry.file(function (f) {
          // Directly-dropped files: accept anything (PDFs, docs, zips…).
          // Files found *inside* a dropped folder: media only, so a folder
          // drag doesn't slurp junk (.DS_Store, Thumbs.db, etc.).
          resolve(topLevel || MEDIA_EXTS.test(f.name) ? [f] : []);
        }, function () { resolve([]); });
      } else if (entry.isDirectory) {
        var reader = entry.createReader();
        var allEntries = [];
        (function readBatch() {
          reader.readEntries(function (entries) {
            if (entries.length === 0) {
              Promise.all(allEntries.map(function (e) { return readEntriesRecursive(e, false); }))
                .then(function (results) {
                  resolve([].concat.apply([], results));
                });
            } else {
              allEntries = allEntries.concat(Array.from(entries));
              readBatch();
            }
          }, function () { resolve([]); });
        })();
      } else {
        resolve([]);
      }
    });
  }

  function handleDrop(dataTransfer, albumId) {
    var items = dataTransfer.items;
    if (!items || !items.length) {
      if (dataTransfer.files.length > 0) handleFiles(dataTransfer.files, albumId);
      return;
    }
    var entries = [];
    for (var i = 0; i < items.length; i++) {
      var entry = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (entry) entries.push(entry);
    }
    if (entries.length === 0) {
      if (dataTransfer.files.length > 0) handleFiles(dataTransfer.files, albumId);
      return;
    }
    Promise.all(entries.map(function (e) { return readEntriesRecursive(e, true); })).then(function (results) {
      var files = [].concat.apply([], results);
      if (files.length > 0) handleFiles(files, albumId);
      else toast('No media files found in folder');
    });
  }

  // ── Upload ──────────────────────────────────────────────
  // 裝置端預查重的單檔上限。sha256Hex 得把整個檔用 arrayBuffer() 讀進記憶體,
  // 手機(iOS Safari 尤甚)遇到 1 分鐘影片(100~300MB)會卡死或 promise 永遠不 resolve
  // → dedupePreCheck 的 finish() 不會跑 → 檔案進不了佇列,上傳「完全沒反應」
  // (2026-09-10 實案;同一坑的大批次版本見 handleFiles 的 >12 檔跳過)。
  // 超過上限就跳過預查直接上傳 —— 伺服器 savePhoto 本來就依內容雜湊去重。
  var DEDUP_MAX_BYTES = 64 * 1024 * 1024;

  function handleFiles(fileList, albumId) {
    var files = Array.isArray(fileList) ? fileList : Array.from(fileList);
    beacon('files-selected', {
      count: files.length,
      files: files.slice(0, 5).map(function (f) { return { name: f.name, size: f.size, type: f.type }; })
    });
    if (files.length === 0) return;
    // 這批檔案要不要上鎖,在加入的這一刻就定案(見 stampUploadPassword)。
    stampUploadPassword(files);
    stampUploadAlbum(files, albumId);
    // 大批次(尤其 iOS Safari)在裝置端把每個檔讀進記憶體算 SHA-256 會爆記憶體/卡死,
    // 導致整批都不進佇列(「按加入沒東西」)。檔案多時就跳過裝置端預查重,直接上傳 ——
    // 伺服器 savePhoto 本來就會依內容雜湊去重,不會存到重複檔,只是多傳一點點。
    if (files.length > 12) { queueFiles(files); return; }
    // 同理:單檔都不大但「加總」太大,逐檔 arrayBuffer() 一樣會把手機記憶體吃死。
    var totalBytes = 0;
    for (var ti = 0; ti < files.length; ti++) totalBytes += files[ti].size || 0;
    if (totalBytes > 256 * 1024 * 1024) { queueFiles(files); return; }
    // Skip re-uploading files the user already has (matched by content hash) —
    // saves the whole transfer instead of finding out server-side after upload.
    if (files.length > 20) toast('Checking ' + files.length + ' files for duplicates…');
    dedupePreCheck(files, function (toUpload, skipped, found) {
      // 丟進來的檔已經有了 = 他在找這張:直接打開給他看,不只說「重複」
      var viewable = (found || []).filter(isViewableFound);
      if (viewable.length > 0) showFoundPhotos(viewable);
      else if (skipped > 0) {
        toast(skipped + ' duplicate' + (skipped > 1 ? 's' : '') + ' skipped — already uploaded');
      }
      if (toUpload.length > 0) queueFiles(toUpload);
    });
  }

  // ── Screen Wake Lock:手機鎖屏/退背景會凍結 JS,整個上傳佇列陪睡
  // (2026-10-26 實案:百張批次卡 59/100,其餘 41 張在手機裡睡到使用者點回來)。
  // 佇列有活時保持螢幕常亮;切回前景時重新上鎖(系統會在背景自動釋放 wake lock)。
  var wakeLock = null;
  function acquireWakeLock() {
    if (wakeLock || !('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (wl) {
      wakeLock = wl;
      wl.addEventListener('release', function () { wakeLock = null; });
    }).catch(function () {});
  }
  function releaseWakeLock() {
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    if (pending.length > 0 || uploading > 0) acquireWakeLock();
    // 回前景:失敗的自動重排(鎖屏斷線的自癒最後一哩)
    if (failedFiles.length > 0 && pending.length === 0) requeueFailed();
  });

  // ── 終局驗證:批次跑完後拿「全部檔案的內容雜湊」去問伺服器,親口確認
  // 每一張都在雲端才顯示「可安全刪除手機照片」。缺的自動補傳再驗,最多 3 輪。
  // (2026-10-26 需求:計數器卡 57/99 使用者不敢刪手機 — 自我回報不可信,要獨立查核)
  var verifyFiles = [];        // 本批次所有進過佇列的 File
  var failedFiles = [];        // 重試額度用盡的 File(等 retry-all / 回前景自動重排)
  var verifyState = 'idle';    // idle | running | done
  var verifyRounds = 0;
  // 位元組級進度:進度條按「已完成+在途」位元組連續流動,不再跟著波次跳格
  // (H2 公平分頻讓 10 路同時完成 → 張數計數「跳10→停→跳10」被誤讀成卡住)
  var batchTotalBytes = 0;
  var inflightBytes = 0;
  var lastSummaryPaint = 0;
  var verifyIds = [];          // 本批次伺服器回的入庫 id(LAN http 無 crypto.subtle 時用 id 點名驗證)

  // ── LAN 模式 UI:徽章 + 票證指引;公網頁則掛「LAN 高速模式」換軌按鈕
  function initLanUx() {
    if (SELF_HOST) return; // 換軌票證是代管版會員登入的東西
    if (LAN_MODE) {
      var badge = document.createElement('div');
      badge.className = 'lan-badge';
      badge.textContent = '⚡ LAN 高速模式';
      document.body.appendChild(badge);
      if (!getToken()) {
        badge.className = 'lan-badge expired';
        badge.textContent = '⚡ LAN 票證不在/已過期 — 回 pokkit.isnowfriend.com 重按「LAN 高速模式」';
      }
    }
  }
  setTimeout(initLanUx, 2500);

  function queueFiles(files) {
    $queueSection.hidden = false;
    acquireWakeLock();
    // Init batch counters if starting fresh
    if (pending.length === 0 && uploading === 0) {
      batchTotal = 0;
      batchDone = 0;
      batchFailed = 0;
      batchBytes = 0;
      batchTotalBytes = 0;
      inflightBytes = 0;
      batchStartTime = Date.now();
      verifyFiles = [];
      failedFiles = [];
      verifyIds = [];
      verifyState = 'idle';
      verifyRounds = 0;
      var oldVerdict = document.getElementById('batchVerdict');
      if (oldVerdict) oldVerdict.remove();
    }
    batchTotal += files.length;
    for (var i = 0; i < files.length; i++) {
      pending.push(files[i]);
      verifyFiles.push(files[i]);
      batchTotalBytes += files[i].size || 0;
    }
    updateQueueSummary();
    processQueue();
  }

  function showVerdict(html, cls) {
    var v = document.getElementById('batchVerdict');
    if (!v) {
      v = document.createElement('div');
      v.id = 'batchVerdict';
      $queueSection.insertBefore(v, $queueSection.firstChild);
    }
    v.className = 'batch-verdict ' + (cls || '');
    v.innerHTML = html;
    $queueSection.hidden = false;
  }

  function requeueFailed() {
    if (failedFiles.length === 0) return;
    var again = failedFiles;
    failedFiles = [];
    batchFailed = 0;
    var rows = $queueList.querySelectorAll('.queue-item');
    for (var i = 0; i < rows.length; i++) rows[i].remove();
    acquireWakeLock();
    for (var j = 0; j < again.length; j++) pending.push(again[j]);
    updateQueueSummary();
    processQueue();
  }

  // 一次只算一張的序列式 SHA-256(手機安全:單一 3MB 暫存,算完即棄)
  function hashSequential(files, idx, out, done) {
    if (idx >= files.length) { done(out); return; }
    var f = files[idx];
    if (!window.crypto || !window.crypto.subtle || !f.arrayBuffer || f.size > 32 * 1024 * 1024) {
      out.push(null);
      hashSequential(files, idx + 1, out, done);
      return;
    }
    f.arrayBuffer()
      .then(function (buf) { return crypto.subtle.digest('SHA-256', buf); })
      .then(function (digest) {
        var b = new Uint8Array(digest), hex = '';
        for (var i = 0; i < b.length; i++) hex += b[i].toString(16).padStart(2, '0');
        out.push(hex);
        setTimeout(function () { hashSequential(files, idx + 1, out, done); }, 0);
      })
      .catch(function () { out.push(null); hashSequential(files, idx + 1, out, done); });
  }

  // http LAN 環境沒有 crypto.subtle(非安全上下文)算不了雜湊 —
  // 改用「入庫 id 點名」:上傳回應給的 id 逐筆向伺服器確認存在。
  function runIdVerify(total) {
    var ids = [];
    var seen = {};
    for (var i = 0; i < verifyIds.length && ids.length < 500; i++) {
      if (!seen[verifyIds[i]]) { seen[verifyIds[i]] = 1; ids.push(verifyIds[i]); }
    }
    showVerdict('驗證中… 伺服器逐筆點名 ' + ids.length + ' 筆', 'pending');
    var xhr2 = new XMLHttpRequest();
    xhr2.open('GET', '/api/photos/status?ids=' + encodeURIComponent(ids.join(',')));
    setAuthHeader(xhr2);
    xhr2.timeout = 20000;
    var bad = function () {
      verifyState = 'done';
      showVerdict('⚠ 無法連線驗證 — 上傳計數 ' + batchDone + '/' + total + '。請重新整理相簿人工核對。', 'warn');
    };
    xhr2.addEventListener('error', bad);
    xhr2.addEventListener('timeout', bad);
    xhr2.addEventListener('load', function () {
      if (xhr2.status < 200 || xhr2.status >= 300) { bad(); return; }
      var found = 0;
      try {
        var st = (JSON.parse(xhr2.responseText) || {}).statuses || {};
        for (var j = 0; j < ids.length; j++) if (st[ids[j]]) found++;
      } catch (_) { /* */ }
      verifyState = 'done';
      releaseWakeLock();
      if (found >= total && failedFiles.length === 0) {
        showVerdict('✅ 伺服器點名確認 ' + found + '/' + total + ' 筆已入庫<br><strong>手機上的這批照片可以安全刪除</strong>', 'ok');
      } else {
        showVerdict('⚠ 點名 ' + found + '/' + total + ' — 有缺,請重傳一次這批(已在雲端的會自動跳過)。', 'warn');
      }
    });
    xhr2.send();
  }

  function runFinalVerify() {
    // 訪客沒有檔案庫可核對,傳完拿到連結就結束了
    if (!currentUser) {
      verifyState = 'done';
      releaseWakeLock();
      return;
    }
    verifyState = 'running';
    verifyRounds++;
    var total = verifyFiles.length;
    if (!window.crypto || !window.crypto.subtle) { runIdVerify(total); return; }
    showVerdict('驗證中… 正在跟伺服器逐張核對 ' + total + ' 張 (' + verifyRounds + '/3)', 'pending');
    hashSequential(verifyFiles, 0, [], function (hashes) {
      var toQuery = [];
      for (var i = 0; i < hashes.length; i++) if (hashes[i]) toQuery.push(hashes[i]);
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/check-hashes');
      setAuthHeader(xhr);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.timeout = 20000;
      var fallback = function () {
        verifyState = 'done';
        showVerdict('⚠ 無法連線驗證 — 上傳計數 ' + batchDone + '/' + total + '。請稍後重新整理相簿人工核對。', 'warn');
      };
      xhr.addEventListener('error', fallback);
      xhr.addEventListener('timeout', fallback);
      xhr.addEventListener('load', function () {
        // 非 2xx 不准當「缺檔」亂報 — 401=登入過期要老實說,其他錯誤=無法驗證
        if (xhr.status === 401) {
          verifyState = 'done';
          releaseWakeLock();
          showVerdict('⚠ 登入已過期,無法向伺服器驗證 — <strong>請先重新登入</strong>,再重傳一次這批(已在雲端的會自動跳過)。', 'warn');
          return;
        }
        if (xhr.status < 200 || xhr.status >= 300) { fallback(); return; }
        var existing = {};
        try { existing = (JSON.parse(xhr.responseText) || {}).existing || {}; } catch (_) { /* */ }
        var missing = [], unverifiable = 0;
        for (var i = 0; i < verifyFiles.length; i++) {
          if (!hashes[i]) { unverifiable++; continue; }
          if (!existing[hashes[i]]) missing.push(verifyFiles[i]);
        }
        if (missing.length === 0) {
          verifyState = 'done';
          var note = unverifiable > 0 ? '(' + unverifiable + ' 張過大無法核對,請人工確認)' : '';
          showVerdict('✅ 已驗證 ' + (total - unverifiable) + '/' + total + ' 張都在雲端' + note + '<br><strong>手機上的這批照片可以安全刪除</strong>', 'ok');
          releaseWakeLock();
        } else if (verifyRounds >= 3) {
          verifyState = 'done';
          releaseWakeLock();
          showVerdict('⚠ 驗證 3 輪後仍有 ' + missing.length + ' 張不在雲端 — <strong>請勿刪除手機照片</strong>,稍後重傳這批。', 'warn');
        } else {
          showVerdict('驗證發現 ' + missing.length + ' 張缺漏,自動補傳中…', 'pending');
          verifyState = 'idle'; // 補傳完成後 processQueue 會再觸發下一輪驗證
          for (var m = 0; m < missing.length; m++) pending.push(missing[m]);
          batchTotal += missing.length;
          processQueue();
        }
      });
      xhr.send(JSON.stringify({ hashes: toQuery }));
    });
  }

  function onQueueDrained() {
    if (batchTotal === 0 || verifyState === 'running' || verifyState === 'done') return;
    if (failedFiles.length > 0) {
      showVerdict(
        '⚠ ' + failedFiles.length + ' 張上傳失敗 — <button type="button" id="retryAllBtn" class="queue-retry">全部重試</button>',
        'warn'
      );
      var btn = document.getElementById('retryAllBtn');
      if (btn) btn.addEventListener('click', requeueFailed);
      return;
    }
    runFinalVerify();
  }

  // SHA-256 of a File as hex (matches the server's content hash). Calls cb(null)
  // when hashing isn't possible (no Web Crypto / insecure context / file too big).
  function sha256Hex(file, cb) {
    if (!window.crypto || !window.crypto.subtle || !file.arrayBuffer || file.size > DEDUP_MAX_BYTES) {
      cb(null);
      return;
    }
    file.arrayBuffer()
      .then(function (buf) { return crypto.subtle.digest('SHA-256', buf); })
      .then(function (digest) {
        var b = new Uint8Array(digest), hex = '';
        for (var i = 0; i < b.length; i++) hex += b[i].toString(16).padStart(2, '0');
        cb(hex);
      })
      .catch(function () { cb(null); });
  }

  // Hash all files (limited concurrency), ask the server which already exist,
  // then split into [toUpload, skippedCount]. On any failure, upload everything.
  function dedupePreCheck(files, done) {
    if (!window.crypto || !window.crypto.subtle) { done(files, 0); return; }
    var hashes = new Array(files.length);
    var idx = 0, active = 0, completed = 0;
    function pump() {
      while (active < 4 && idx < files.length) {
        (function (i) {
          active++;
          sha256Hex(files[i], function (h) {
            hashes[i] = h; active--; completed++;
            if (completed === files.length) finish();
            else pump();
          });
        })(idx++);
      }
    }
    function finish() {
      var toQuery = [];
      for (var i = 0; i < files.length; i++) if (hashes[i]) toQuery.push(hashes[i]);
      if (toQuery.length === 0) { done(files, 0); return; }
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/check-hashes');
      setAuthHeader(xhr);
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.addEventListener('load', function () {
        var existing = {};
        if (xhr.status >= 200 && xhr.status < 300) {
          try { existing = (JSON.parse(xhr.responseText) || {}).existing || {}; } catch (_) { /* */ }
        }
        var toUpload = [], skipped = 0, found = [], foundIds = {};
        for (var i = 0; i < files.length; i++) {
          var hit = hashes[i] && existing[hashes[i]];
          if (!hit) { toUpload.push(files[i]); continue; }
          skipped++;
          if (!foundIds[hit.id]) { foundIds[hit.id] = true; found.push(hit); }
        }
        done(toUpload, skipped, found);
      });
      xhr.addEventListener('error', function () { done(files, 0); });
      // 預檢掛了不准卡住整批 — 逾時就全部當新檔上傳(伺服器端還有去重兜底)
      xhr.timeout = 15000;
      xhr.addEventListener('timeout', function () { done(files, 0); });
      xhr.send(JSON.stringify({ hashes: toQuery }));
    }
    pump();
  }

  function updateQueueSummary() {
    var $summary = document.getElementById('queueSummary');
    if (batchTotal <= SUMMARY_THRESHOLD) {
      if ($summary) $summary.hidden = true;
      return;
    }
    if (!$summary) {
      $summary = document.createElement('div');
      $summary.id = 'queueSummary';
      $summary.className = 'queue-summary';
      $queueSection.insertBefore($summary, $queueList);
    }
    $summary.hidden = false;
    // Hide individual items in summary mode
    $queueList.hidden = true;
    var elapsed = (Date.now() - batchStartTime) / 1000 || 1;
    var liveBytes = batchBytes + inflightBytes;
    var speed = liveBytes / elapsed;
    var finished = batchDone + batchFailed;
    var pct = batchTotalBytes > 0 ? Math.min(100, Math.round((liveBytes / batchTotalBytes) * 100)) : (batchTotal > 0 ? Math.round((finished / batchTotal) * 100) : 0);
    $summary.innerHTML =
      '<div class="queue-summary-text">' +
        'Uploading ' + finished + ' / ' + batchTotal.toLocaleString() +
        (batchFailed > 0 ? ' <span class="queue-summary-fail">(' + batchFailed + ' failed)</span>' : '') +
        ' &middot; ' + formatBytes(Math.round(speed)) + '/s' +
      '</div>' +
      '<div class="queue-summary-bar"><div class="queue-summary-fill" style="width:' + pct + '%"></div></div>';
    if (finished >= batchTotal) {
      $summary.innerHTML =
        '<div class="queue-summary-text queue-summary-done">' +
          'Done! ' + batchDone + ' uploaded' +
          (batchFailed > 0 ? ', ' + batchFailed + ' failed' : '') +
        '</div>';
      setTimeout(function () {
        $summary.hidden = true;
        $queueList.hidden = false;
        $queueSection.hidden = true;
      }, 3000);
    }
  }

  function processQueue() {
    while (uploading < MAX_CONCURRENT && pending.length > 0) {
      uploadFile(pending.shift());
    }
    if (pending.length === 0 && uploading === 0) onQueueDrained();
  }

  function uploadFile(file, attempt) {
    attempt = attempt || 0;
    uploading++;
    var inSummaryMode = batchTotal > SUMMARY_THRESHOLD;

    var row = document.createElement('div');
    row.className = 'queue-item';
    if (inSummaryMode) row.hidden = true;

    var name = document.createElement('span');
    name.className = 'queue-name';
    name.textContent = file.name;

    var size = document.createElement('span');
    size.className = 'queue-size';
    size.textContent = formatBytes(file.size);

    var progWrap = document.createElement('div');
    progWrap.className = 'queue-progress';
    var bar = document.createElement('div');
    bar.className = 'queue-bar';
    progWrap.appendChild(bar);

    var pct = document.createElement('span');
    pct.className = 'queue-pct';
    pct.textContent = attempt > 0 ? 'retry ' + attempt : '0%';

    row.appendChild(name);
    row.appendChild(size);
    row.appendChild(progWrap);
    row.appendChild(pct);
    $queueList.appendChild(row);

    // Schedule an automatic retry with exponential backoff for transient failures.
    // Returns true if a retry was scheduled (caller should NOT count a failure yet).
    function autoRetry() {
      settleInflight();
      dropLan();
      if (attempt >= MAX_UPLOAD_RETRIES) return false;
      var delay = Math.pow(2, attempt) * 1000; // 1s, 2s, 4s
      uploading--;
      row.remove();
      setTimeout(function () { uploadFile(file, attempt + 1); }, delay);
      return true;
    }

    // Permanent failure: count it and show a manual Retry button on the row.
    function failPermanently(msg) {
      settleInflight();
      batchFailed++;
      if (failedFiles.indexOf(file) < 0) failedFiles.push(file);
      bar.classList.add('error');
      bar.style.width = '100%';
      if (msg) toast(file.name + ': ' + msg, true);

      pct.textContent = '';
      var retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'queue-retry';
      retryBtn.textContent = '↺ Retry';
      retryBtn.title = 'Retry upload';
      retryBtn.addEventListener('click', function () {
        batchFailed = Math.max(0, batchFailed - 1);
        row.remove();
        $queueSection.hidden = false;
        pending.push(file); // fresh attempt count
        updateQueueSummary();
        processQueue();
      });
      row.replaceChild(retryBtn, pct);

      uploading--;
      updateQueueSummary();
      processQueue();
    }

    // Success path shared by both transports (response JSON has the same shape).
    function handleSuccess(data) {
      settleInflight();
      if (data && data.id) verifyIds.push(data.id);
      batchDone++;
      batchBytes += file.size;
      bar.style.width = '100%';
      bar.classList.add('done');
      pct.textContent = '';
      try {
        if (data && data.status) {
          // Photo/video upload response
          if (data.deduplicated) {
            toast('Already backed up');
            reloadGridSoon(); // 伺服器已把它排回最上面
          } else if (data.status === 'processing') {
            pollPhotoStatus(data.id);
          }
          if (currentAlbumId && !$gallerySection.hidden) {
            openAlbum(currentAlbumId, currentAlbumName);
          } else if (uploadAlbumFor(file) && !$albumsSection.hidden) {
            refreshAlbumsSoon(); // 拖到卡片上的:更新那張卡片的張數與封面
          }
        } else if (data) {
          showResult(data);
          addFileRow(data);
          filesOffset++;
          $emptyState.style.display = 'none';
          // 單檔上傳完直接把分享連結放進剪貼簿 — 批次上傳不搶 (會蓋好幾次)
          if (batchTotal === 1 && data.url && navigator.clipboard) {
            navigator.clipboard.writeText(data.url).then(function () {
              toast(window.t ? window.t('Link copied') : 'Link copied');
            }).catch(function () { /* clipboard needs user gesture on some browsers */ });
          }
        }
      } catch (_) { /* */ }
      uploading--;
      updateQueueSummary();
      processQueue();
      scheduleStatsRefresh();
      setTimeout(function () {
        row.style.opacity = '0';
        row.style.transition = 'opacity 0.3s';
        setTimeout(function () {
          row.remove();
          // verdict(終局驗證結果)還掛著時不收合 — 使用者要看到「可安全刪除」那行
          if ($queueList.children.length === 0 && !document.getElementById('batchVerdict')) $queueSection.hidden = true;
        }, 300);
      }, 2000);
    }

    // 登入態但當下拿不到有效 token(過期/SDK 刷新中)→ 絕不准靜默降級成 guest 上傳
    // (guest 檔 7 天過期、不進相簿 — 使用者以為備份好了,一週後人間蒸發)。
    // SDK 還在刷新就排重試;真的過期就老實失敗要求重新登入。
    if (currentUser && !getToken()) {
      if (sdkBusy() && autoRetry()) return;
      authExpired();
      failPermanently(window.t ? window.t('Session expired — please log in again') : 'Session expired — please log in again');
      return;
    }

    // Large files: chunked transport. Keeps every request far below the edge
    // proxy body cap; failed chunks retry inside the client, and a failed upload
    // keeps its uploadId so the manual Retry only re-sends what is missing.
    if (file.size > CHUNK_THRESHOLD) {
      if (!currentUser) {
        // Guest 單檔上限 = 64MB (chunked 需要帳號); server 端同樣會擋
        failPermanently(window.t ? window.t('Sign up free to upload files over 64MB.') : 'Sign up free to upload files over 64MB.');
        return;
      }
      if (!window.ChunkedUpload) {
        beacon('chunked-client-missing', { name: file.name, size: file.size });
        // never fall back to the one-shot POST: the edge proxy would 413 it after the whole upload
        failPermanently('Large-file uploader failed to load — please reload the page');
        return;
      }
      beacon('chunked-start', { name: file.name, size: file.size });
      var meta = {};
      var completeBody = {};
      var cpw = uploadPasswordFor(file);
      if (cpw) completeBody.password = cpw; // secrets go with the final request only, never into session meta
      var cexp = $expirySelect.value;
      if (cexp && cexp !== 'forever') meta.expiresIn = cexp;
      if (uploadAlbumFor(file)) meta.album_id = uploadAlbumFor(file);
      pct.textContent = file.__chunkUploadId ? 'resume' : pct.textContent;
      window.ChunkedUpload.uploadChunked(file, {
        endpoint: CHUNKED_ENDPOINT,
        lan: true,   // 在家就走家裡網路 (見 upBase)
        getHeaders: function () {
          var token = getToken();
          return token ? { Authorization: 'Bearer ' + token } : {};
        },
        meta: meta,
        completeBody: completeBody,
        uploadId: file.__chunkUploadId || undefined,
        // 「卡在某個百分比」只有這幾個事件看得出卡在哪 (回應掉了 / 重送 / 補救成功)
        onEvent: function (e) {
          beacon('chunked-' + e.type, { name: file.name, size: file.size, index: e.index, readyState: e.readyState, waitedMs: e.waitedMs, code: e.code, status: e.status, attempt: e.attempt });
        },
        onProgress: function (p) {
          bar.style.width = p.percent + '%';
          pct.textContent = p.percent + '%';
        }
      }).then(function (data) {
        file.__chunkUploadId = null;
        handleSuccess(data);
      }, function (err) {
        // Only a transient failure leaves a session worth resuming; a 4xx means the
        // server dropped it, so forget the id or Retry would 404 forever.
        beacon('chunked-fail', { name: file.name, size: file.size, msg: String((err && err.message) || err), code: err && err.code, status: err && err.status });
        file.__chunkUploadId = (err && err.resumable && err.uploadId) ? err.uploadId : null;
        if (err && err.resumable) dropLan();   // 家裡那條斷了 → 重試走公開網址 (同一台伺服器, 已傳的分片不掉)
        if (err && err.status === 401) {
          authExpired();
          failPermanently(null);
          return;
        }
        if (err && err.status === 413 && err.code === 'quota') {
          quotaWall(err.body || {});
          failPermanently(null);
          return;
        }
        if (err && (err.code === 'network' || err.code === 'timeout' || err.status >= 500)) {
          if (autoRetry()) return;
        }
        failPermanently((err && err.message) || 'Upload failed');
      });
      return;
    }

    var xhr = new XMLHttpRequest();
    var fd = new FormData();

    // Fields MUST come before file — @fastify/multipart stops parsing after file
    var pw = uploadPasswordFor(file);
    if (pw) fd.append('password', pw);
    var exp = $expirySelect.value;
    if (exp && exp !== 'forever') fd.append('expiresIn', exp);
    if (uploadAlbumFor(file)) fd.append('album_id', uploadAlbumFor(file));
    fd.append('file', file);

    // 進度停滯偵測:到 CF 的 HTTP/2 連線約每 140MB 會無聲卡死(不報錯、位元組
    // 不動),10 個槽全被佔住乾等 — 實測佇列每 ~57 張停整整 120 秒(= 舊逾時)。
    // 沒動就主動 abort → autoRetry 秒接手 (判斷見 uploadStalled)。比砍短 xhr.timeout 聰明:
    // 慢網路只要有在動就不會被誤殺。
    var lastProgressAt = Date.now();
    if (lastAnyProgressAt < lastProgressAt - STALL_ALL_MS) lastAnyProgressAt = lastProgressAt;
    var stallTimer = setInterval(function () {
      if (uploadStalled(Date.now(), lastProgressAt, lastAnyProgressAt)) {
        clearInterval(stallTimer);
        stallTimer = null;
        xhr.abort();
      }
    }, 2500);
    function clearStallTimer() {
      if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
    }

    var sentBytes = 0;
    function settleInflight() {
      inflightBytes -= sentBytes;
      if (inflightBytes < 0) inflightBytes = 0;
      sentBytes = 0;
    }

    xhr.upload.addEventListener('progress', function (e) {
      lastAnyProgressAt = lastProgressAt = Date.now();
      inflightBytes += e.loaded - sentBytes;
      sentBytes = e.loaded;
      if (e.lengthComputable) {
        var p = Math.round((e.loaded / e.total) * 100);
        bar.style.width = p + '%';
        pct.textContent = p + '%';
      }
      // 位元組級總進度:節流 300ms 重繪,讓總進度條連續流動
      if (Date.now() - lastSummaryPaint > 300) {
        lastSummaryPaint = Date.now();
        updateQueueSummary();
      }
    });

    // 檔案本體送完後只剩等伺服器回應,這段不會再有進度事件 — 交給 xhr.timeout 管,
    // 不然伺服器忙個十幾秒就把已經傳完的檔案砍掉重傳。
    xhr.upload.addEventListener('load', clearStallTimer);

    xhr.addEventListener('abort', function () {
      clearStallTimer();
      if (autoRetry()) return;
      failPermanently('Connection stalled');
    });

    xhr.addEventListener('load', function () {
      clearStallTimer();
      // Rate limited — always retry (separate from the transient-error budget)
      if (xhr.status === 429) {
        // 訪客今日額度用完:重試也沒用,別卡在無限重試
        var limitBody = null;
        try { limitBody = JSON.parse(xhr.responseText); } catch (_) { /* */ }
        if (limitBody && limitBody.code === 'guest_daily_limit') {
          failPermanently(window.t ? window.t(limitBody.error) : limitBody.error);
          // 原因要講在登入視窗之前,不然使用者只看到突然跳登入
          toast(limitBody.error);
          startLogin(true);
          return;
        }
        settleInflight();
        uploading--;
        row.remove();
        pending.unshift(file);
        setTimeout(processQueue, 3000);
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        var okData = null;
        try { okData = JSON.parse(xhr.responseText); } catch (_) { /* */ }
        handleSuccess(okData);
        return;
      }

      if (xhr.status === 401) {
        // Auth expired — not transient; needs re-login. Offer manual retry.
        authExpired();
        failPermanently(null);
        return;
      }

      if (xhr.status === 413) {
        // 413 有兩種:容量滿了 (回應裡有上限) 或這個檔案本身太大。重試都沒用。
        var tooBig = null;
        try { tooBig = JSON.parse(xhr.responseText); } catch (_) { /* */ }
        if (tooBig && (tooBig.maxBytes || tooBig.maxPhotos)) {
          quotaWall(tooBig);
          failPermanently(null);
          return;
        }
        failPermanently((tooBig && tooBig.error) || 'File too large');
        return;
      }

      if (xhr.status >= 500) {
        // Transient server error — auto-retry, then fall back to manual.
        if (autoRetry()) return;
        var serr = 'Server error';
        try { serr = JSON.parse(xhr.responseText).error || serr; } catch (_) { /* */ }
        failPermanently(serr);
        return;
      }

      // Other 4xx — client error, unlikely to succeed on retry; manual only.
      var err = 'Upload failed';
      try { err = JSON.parse(xhr.responseText).error || err; } catch (_) { /* */ }
      failPermanently(err);
    });

    xhr.addEventListener('error', function () {
      clearStallTimer();
      // Network error — transient, auto-retry then fall back to manual.
      if (autoRetry()) return;
      failPermanently('Network error');
    });

    xhr.addEventListener('timeout', function () {
      clearStallTimer();
      if (autoRetry()) return;
      failPermanently('Timed out');
    });

    upBase().then(function (base) {
      xhr.open('POST', base + '/upload');
      var uploadAsMember = !!currentUser;
      // 必設:預設 timeout=0=無限等。被斬斷的連線在 iOS 上常不觸發 error 事件,
      // 殭屍請求永久佔用併發槽,累積 10 個就把整個佇列鎖死
      // (2026-10-26 實案:百張批次兩度「卡在 59」)。逾時走 ontimeout → autoRetry。
      xhr.timeout = 120000;
      if (uploadAsMember) setAuthHeader(xhr);
      xhr.send(fd);
    });
  }

  // ── Result Block ────────────────────────────────────────
  function showResult(data) {
    var old = document.querySelector('.result-row');
    if (old) old.remove();

    var fullUrl = data.url;
    if (fullUrl && !fullUrl.startsWith('http')) {
      fullUrl = window.location.origin + fullUrl;
    }

    var block = document.createElement('div');
    block.className = 'result-row';

    var urlRow = document.createElement('div');
    urlRow.className = 'url-row';

    var label = document.createElement('label');
    label.className = 'url-label';
    label.textContent = window.t ? window.t('File URL') : 'File URL';

    var urlBox = document.createElement('div');
    urlBox.className = 'url-box';

    var input = document.createElement('input');
    input.className = 'url-input';
    input.type = 'text';
    input.value = fullUrl;
    input.readOnly = true;
    input.addEventListener('click', function () { input.select(); });

    var copyBtn = document.createElement('button');
    copyBtn.className = 'btn btn-primary';
    copyBtn.textContent = window.t ? window.t('Copy') : 'Copy';
    copyBtn.addEventListener('click', function () { copyUrl(fullUrl); });

    // 傳完想馬上看成果:一鍵開新分頁
    var openBtn = document.createElement('a');
    openBtn.className = 'btn';
    openBtn.href = fullUrl;
    openBtn.target = '_blank';
    openBtn.rel = 'noopener';
    openBtn.textContent = window.t ? window.t('Open') : 'Open';

    urlBox.appendChild(input);
    urlBox.appendChild(openBtn);
    urlBox.appendChild(copyBtn);
    urlRow.appendChild(label);
    urlRow.appendChild(urlBox);
    block.appendChild(urlRow);

    var meta = document.createElement('div');
    meta.style.cssText = 'font-size:11px;color:#71717a;margin-top:8px';
    var metaText = data.filename + ' \u00b7 ' + formatBytes(data.size) + ' \u00b7 ' + (data.mime || 'unknown');
    if (data.has_password) metaText += ' \u00b7 password protected';
    if (data.expires_at) metaText += ' \u00b7 expires ' + formatDate(data.expires_at);
    meta.textContent = metaText;
    block.appendChild(meta);

    $dropzone.parentNode.insertBefore(block, $dropzone.nextSibling);
  }

  // ── Infinite Scroll Helper ──────────────────────────────
  function createScrollLoader(container, loadMore) {
    var sentinel = document.createElement('div');
    sentinel.className = 'scroll-sentinel';
    sentinel.style.height = '1px';
    container.appendChild(sentinel);

    var observer = new IntersectionObserver(function (entries) {
      if (entries[0].isIntersecting) loadMore();
    }, { rootMargin: '200px' });

    observer.observe(sentinel);
    return {
      sentinel: sentinel,
      observer: observer,
      // 每頁渲染完必呼叫:①新 cells 是 append 在哨兵後面,把哨兵挪回最尾端
      // (否則它卡在內容中段)②IO 只在「狀態改變」時觸發 — 哨兵若 load 後
      // 仍在視口內,事件永遠不再來(症狀:滾到底不載入,要先往上再往下)
      // → 手動補量一次,還在視口就直接續載,直到畫面填滿。
      bump: function () {
        container.appendChild(sentinel);
        // 哨兵若 load 後仍留在視口,IO 不會再觸發(無狀態變化)→ 主動補量。
        // loadMore 有自己的 loading 旗標擋重入,安全;下一頁 render 完會再
        // 呼 bump,如此遞迴直到哨兵離開視口或資料載完(旗標為 false 才真的發)。
        setTimeout(function () {
          if (!sentinel.parentNode) return;
          // 清單被藏起來 (人在別的頁面) 時,量出來的位置全是 0,會被當成「還在畫面裡」
          // 而一頁接一頁載到完。藏著就不補量;之後清單出現,上面的 IO 會自己觸發。
          if (!sentinel.getClientRects().length) return;
          var r = sentinel.getBoundingClientRect();
          if (r.top < window.innerHeight + 200) loadMore();
        }, 80);
      },
      destroy: function () {
        observer.disconnect();
        if (sentinel.parentNode) sentinel.remove();
      }
    };
  }

  // ── File List ───────────────────────────────────────────
  var fileSearchQ = '';
  (function bindFileSearch() {
    var input = document.getElementById('fileSearch');
    if (!input) return;
    var deb = null;
    input.addEventListener('input', function () {
      if (deb) clearTimeout(deb);
      deb = setTimeout(function () {
        deb = null;
        var v = input.value.trim();
        if (v === fileSearchQ) return;
        fileSearchQ = v;
        loadFiles();
      }, 300);
    });
  })();

  function loadFiles() {
    // Reset scroll state
    filesOffset = 0;
    filesHasMore = true;
    filesLoading = false;
    if (filesScrollLoader) { filesScrollLoader.destroy(); filesScrollLoader = null; }

    if (!currentUser) {
      $fileList.innerHTML = '';
      $emptyState.style.display = '';
      $emptyState.querySelector('.empty-state-text').textContent = 'Login to manage files';
      $fileList.appendChild($emptyState);
      return;
    }

    $fileList.innerHTML = '';
    $emptyState.style.display = 'none';
    loadFilesPage();
  }

  function loadFilesPage() {
    if (filesLoading || !filesHasMore) return;
    filesLoading = true;

    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/files?limit=' + FILES_PAGE_SIZE + '&offset=' + filesOffset + (fileSearchQ ? '&q=' + encodeURIComponent(fileSearchQ) : ''));
    setAuthHeader(xhr);

    xhr.addEventListener('load', function () {
      filesLoading = false;
      if (xhr.status === 200) {
        try {
          var files = JSON.parse(xhr.responseText);
          if (filesOffset === 0 && files.length === 0) {
            $emptyState.style.display = '';
            $emptyState.querySelector('.empty-state-text').textContent = fileSearchQ
              ? (window.t ? window.t('No match for') : 'No match for') + ' \u300c' + fileSearchQ + '\u300d'
              : 'No files yet';
            $fileList.appendChild($emptyState);
            return;
          }
          // Files come pre-sorted from backend (uploaded_at DESC)
          // Deduplicate against already-rendered rows
          for (var i = 0; i < files.length; i++) {
            if (!$fileList.querySelector('[data-id="' + files[i].id + '"]')) {
              addFileRow(files[i], true);
            }
          }
          filesOffset += files.length;
          if (files.length < FILES_PAGE_SIZE) {
            filesHasMore = false;
            if (filesScrollLoader) { filesScrollLoader.destroy(); filesScrollLoader = null; }
          } else if (!filesScrollLoader) {
            filesScrollLoader = createScrollLoader($fileList, loadFilesPage);
          } else {
            // Re-append sentinel to end
            filesScrollLoader.bump();
          }
        } catch (_) { /* */ }
      } else if (xhr.status === 401) {
        // Mid-init race: reconcileAuth reloads the list once the fresh token
        // lands, so don't flash "expired" at someone who's still logged in.
        if (sdkBusy()) return;
        $fileList.innerHTML = '';
        $emptyState.style.display = '';
        // 未登入者本來就沒權限看檔案列表 — 引導登入,別說「過期」
        var wasLoggedIn = currentUser || loadCachedUser();
        $emptyState.querySelector('.empty-state-text').textContent =
          wasLoggedIn ? 'Session expired, please login again' : 'Log in to see your files';
        $fileList.appendChild($emptyState);
      }
    });

    xhr.send();
  }

  function buildUrl(entry) {
    return '/f/' + entry.id;
  }

  function addFileRow(entry, append) {
    var url = entry.url || buildUrl(entry);
    var fullUrl = url;
    if (fullUrl && !fullUrl.startsWith('http')) {
      fullUrl = window.location.origin + url;
    }
    if (entry.url && entry.url.startsWith('http')) fullUrl = entry.url;

    var row = document.createElement('div');
    row.className = 'file-row';
    row.dataset.id = entry.id;

    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'file-checkbox';
    checkbox.checked = !!selectedFiles[entry.id];
    checkbox.dataset.filename = entry.filename;
    checkbox.addEventListener('change', function () {
      if (checkbox.checked) { selectedFiles[entry.id] = entry.filename; }
      else { delete selectedFiles[entry.id]; }
      updateSelectionBar();
    });
    row.appendChild(checkbox);

    if (entry.media_type === 'video') {
      // Videos have a generated poster at /photos/:id/thumb.webp (same one the
      // Videos tab uses) — show it here instead of a grey "VID" text badge.
      var vwrap = document.createElement('div');
      vwrap.className = 'file-thumb-wrap';
      var vimg = document.createElement('img');
      vimg.className = 'file-thumb';
      vimg.src = '/photos/' + entry.id + '/thumb.webp';
      vimg.alt = entry.filename;
      vimg.loading = 'lazy';
      vimg.decoding = 'async';
      vwrap.appendChild(vimg);
      var play = document.createElement('span');
      play.className = 'file-thumb-play';
      play.setAttribute('aria-hidden', 'true');
      play.textContent = '▶';
      vwrap.appendChild(play);
      row.appendChild(vwrap);
    } else if (entry.mime && entry.mime.startsWith('image/')) {
      var img = document.createElement('img');
      img.className = 'file-thumb';
      img.src = '/files/' + entry.id + '/' + encodeURIComponent(entry.filename);
      img.alt = entry.filename;
      img.loading = 'lazy';
      img.decoding = 'async';
      row.appendChild(img);
    } else {
      var icon = document.createElement('div');
      icon.className = 'file-icon';
      icon.textContent = getExt(entry.mime);
      row.appendChild(icon);
    }

    var info = document.createElement('div');
    info.className = 'file-info';

    var nameDiv = document.createElement('div');
    nameDiv.className = 'file-name';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.textContent = entry.filename;
    nameDiv.appendChild(link);

    var metaDiv = document.createElement('div');
    metaDiv.className = 'file-meta';

    var sizeSpan = document.createElement('span');
    sizeSpan.textContent = formatBytes(entry.size);
    var dateSpan = document.createElement('span');
    dateSpan.textContent = formatDate(entry.uploaded_at);

    metaDiv.appendChild(sizeSpan);
    metaDiv.appendChild(dateSpan);

    if (entry.has_password || entry.password_hash) {
      var lockSpan = document.createElement('span');
      lockSpan.textContent = 'locked';
      lockSpan.style.color = '#f59e0b';
      metaDiv.appendChild(lockSpan);
    }

    info.appendChild(nameDiv);
    info.appendChild(metaDiv);
    row.appendChild(info);

    var actions = document.createElement('div');
    actions.className = 'file-actions';

    var cpBtn = document.createElement('button');
    cpBtn.className = 'btn';
    cpBtn.textContent = window.t ? window.t('Copy') : 'Copy';
    cpBtn.addEventListener('click', function () { copyUrl(fullUrl); });

    var rnBtn = document.createElement('button');
    rnBtn.className = 'btn';
    rnBtn.textContent = window.t ? window.t('Rename') : 'Rename';
    rnBtn.addEventListener('click', function () {
      promptDialog(window.t ? window.t('New filename') : 'New filename', { value: link.textContent, okLabel: window.t ? window.t('Rename') : 'Rename' }).then(function (next) {
        if (next === null) return;
        next = next.trim();
        if (!next || next === link.textContent) return;
        apiRequest('PATCH', '/files/' + entry.id, { filename: next }, function (r) {
          if (r && r.ok) {
            link.textContent = r.filename;
            dlBtn.setAttribute('download', r.filename);
            toast(window.t ? window.t('Renamed') : 'Renamed');
          }
        });
      });
    });

    var dlBtn = document.createElement('a');
    dlBtn.className = 'btn';
    dlBtn.textContent = 'Download';
    dlBtn.href = '#';
    dlBtn.addEventListener('click', function (e) {
      e.preventDefault();
      triggerDownload(entry.id, entry.filename);
    });

    var delBtn = document.createElement('button');
    delBtn.className = 'btn btn-danger';
    delBtn.textContent = 'Del';
    delBtn.addEventListener('click', function () { deleteFile(entry.id, row); });

    actions.appendChild(cpBtn);
    actions.appendChild(rnBtn);
    actions.appendChild(dlBtn);

    // Host-only: locate the real file on disk (no download, no duplicate)
    if (isLocalhost()) {
      var locBtn = document.createElement('button');
      locBtn.className = 'btn';
      locBtn.textContent = 'Locate';
      locBtn.title = 'Open this file in the file manager on the server';
      locBtn.addEventListener('click', function () { revealFile(entry.id, locBtn); });

      var pathBtn = document.createElement('button');
      pathBtn.className = 'btn';
      pathBtn.textContent = 'Path';
      pathBtn.title = 'Copy the local disk path of this file';
      pathBtn.addEventListener('click', function () { copyLocalPath(entry.id); });

      actions.appendChild(locBtn);
      actions.appendChild(pathBtn);
    }

    actions.appendChild(delBtn);
    row.appendChild(actions);

    if (append) {
      $fileList.appendChild(row);
    } else if ($fileList.firstChild && $fileList.firstChild !== $emptyState) {
      $fileList.insertBefore(row, $fileList.firstChild);
    } else {
      $fileList.appendChild(row);
    }
  }

  function deleteFile(id, rowEl) {
    confirmDialog(window.t ? window.t('Delete this file?') : 'Delete this file?').then(function (ok) {
    if (!ok) return;

    var xhr = new XMLHttpRequest();
    xhr.open('DELETE', '/files/' + id);
    setAuthHeader(xhr);

    xhr.addEventListener('load', function () {
      if (xhr.status === 200) {
        rowEl.style.opacity = '0';
        rowEl.style.transition = 'opacity 0.2s';
        setTimeout(function () {
          rowEl.remove();
          loadStats();
          if ($fileList.querySelectorAll('.file-row').length === 0) {
            $emptyState.style.display = '';
            $emptyState.querySelector('.empty-state-text').textContent = 'No files yet';
            if (!$fileList.contains($emptyState)) $fileList.appendChild($emptyState);
          }
        }, 200);
        toast('Deleted');
      } else {
        var err = 'Delete failed';
        try { err = JSON.parse(xhr.responseText).error || err; } catch (_) { /* */ }
        toast(err, true);
      }
    });

    xhr.addEventListener('error', function () { toast('Network error', true); });
    xhr.send();
    });
  }

  // ── Stats / Quota ──────────────────────────────────────
  // 先讓人用,快滿了才談升級:用量到這個百分比,升級入口才出現。
  var NEAR_FULL_PERCENT = 75;
  var lastStorageInfo = null;

  function shouldOfferUpgrade(info) {
    if (!info || info.isPremium || info.unlimited) return false;
    return (info.usedPercent || 0) >= NEAR_FULL_PERCENT;
  }

  // 撞到容量上限的那一刻:跳一次對話框講清楚,給下一步。
  // 同一批的檔案會一個接一個撞牆,所以一段時間內只跳一次。
  var QUOTA_WALL_QUIET_MS = 5 * 60 * 1000;
  var quotaWallShownAt = 0;

  function quotaWall(body) {
    if (Date.now() - quotaWallShownAt < QUOTA_WALL_QUIET_MS) return;
    quotaWallShownAt = Date.now();
    scheduleStatsRefresh();
    var tr = function (s) { return window.t ? window.t(s) : s; };
    var lines = [tr('Your space is full.')];
    if (body && body.maxBytes) {
      var fmtQ = function (b) { return formatBytes(b).replace('.0 ', ' '); };
      lines.push(fmtQ(body.usedBytes || 0) + ' / ' + fmtQ(body.maxBytes));
    }
    var paying = !!(lastStorageInfo && lastStorageInfo.isPremium);
    if (paying) {
      lines.push(tr('Delete some files to make room.'));
      confirmDialog(lines.join('\n'), { okLabel: tr('OK'), danger: false });
      return;
    }
    lines.push(tr('Upgrade for more space, then upload again.'));
    confirmDialog(lines.join('\n'), { okLabel: tr('See plans'), danger: false }).then(function (ok) {
      if (ok) navigate('pricing', true);
    });
  }

  function loadStats() {
    apiRequest('GET', '/api/user/storage', null, function (data) {
      if (!data) return;
      lastStorageInfo = data;
      $storageQuota.hidden = false;
      var fmtQ = function (b) { return formatBytes(b).replace('.0 ', ' '); };
      $quotaText.textContent = data.unlimited
        ? fmtQ(data.usedBytes || 0) + ' / \u221e'
        : data.maxBytes
          ? fmtQ(data.usedBytes || 0) + ' / ' + fmtQ(data.maxBytes)
          : data.photoCount.toLocaleString() + ' / ' + data.maxPhotos.toLocaleString() + ' photos';
      $quotaTier.textContent = data.tier;
      $quotaTier.className = 'quota-tier' + (data.isPremium ? ' premium' : '');
      $upgradeBtn.hidden = !shouldOfferUpgrade(data);

      var pct = Math.min(data.usedPercent, 100);
      $quotaFill.style.width = pct + '%';
      $quotaFill.className = 'quota-fill' +
        (pct >= 90 ? ' critical' : pct >= 75 ? ' warning' : '');
    });
  }

  // Debounced quota refresh — during a large batch upload, loadStats() would
  // otherwise fire once per file (hundreds of /api/user/storage requests).
  // Collapse them into a single trailing call.
  var statsRefreshTimer = null;
  function scheduleStatsRefresh() {
    if (statsRefreshTimer) clearTimeout(statsRefreshTimer);
    statsRefreshTimer = setTimeout(function () {
      statsRefreshTimer = null;
      loadStats();
    }, 800);
  }

  $upgradeBtn.addEventListener('click', function () {
    navigate('pricing', true);
  });

  // ── Album share link ──
  var $galleryShare = document.getElementById('galleryShare');
  if ($galleryShare) $galleryShare.addEventListener('click', function () {
    if (!currentAlbumId) return;
    apiRequest('POST', '/api/albums/' + encodeURIComponent(currentAlbumId) + '/share', {}, function (data) {
      if (!data || !data.url) return;
      navigator.clipboard.writeText(data.url).then(function () {
        toast(window.t ? window.t('Share link copied — anyone with it can view this album') : 'Share link copied');
      }).catch(function () {
        // 剪貼簿寫不進去 (舊瀏覽器、非 https):把連結秀出來讓人自己複製
        promptDialog(window.t ? window.t('Share link') : 'Share link', { value: data.url, readOnly: true, okLabel: window.t ? window.t('Close') : 'Close' });
      });
    });
  });

  // ── Tab Switching ──────────────────────────────────────
  $viewTabs.addEventListener('click', function (e) {
    var tab = e.target.closest('.tab');
    if (!tab) return;
    var tabName = tab.dataset.tab;
    switchTab(tabName);
  });

  function switchTab(tabName) {
    exitSelectMode();
    setVideoSelectMode(false);
    // Destroy scroll loaders from previous tab
    if (filesScrollLoader) { filesScrollLoader.destroy(); filesScrollLoader = null; }
    if (galleryScrollLoader) { galleryScrollLoader.destroy(); galleryScrollLoader = null; }
    if (allPhotosScrollLoader) { allPhotosScrollLoader.destroy(); allPhotosScrollLoader = null; }
    currentTab = tabName;
    var tabs = $viewTabs.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle('active', tabs[i].dataset.tab === tabName);
    }
    $filesSection.hidden = tabName !== 'files';
    $albumsSection.hidden = tabName !== 'albums';
    $photosSection.hidden = tabName !== 'photos';
    $videosSection.hidden = tabName !== 'videos';
    $gallerySection.hidden = true;
    if ($accountSection) $accountSection.hidden = true;
    if ($pricingSection) $pricingSection.hidden = true;
    if ($trashSection) $trashSection.hidden = true;
    if ($projectsSection) $projectsSection.hidden = true;
    currentAlbumId = null;
    currentAlbumName = '';
    syncDropTarget();
    if (tabName === 'albums') loadAlbums();
    if (tabName === 'photos') loadAllPhotos();
    if (tabName === 'videos') loadVideos();
  }

  // ── Router: home (landing) + dashboard pages with real URLs ─────
  var $accountSection = document.getElementById('accountSection');
  var $pricingSection = document.getElementById('pricingSection');
  var $trashSection = document.getElementById('trashSection');
  var $projectsSection = document.getElementById('projectsSection');
  var $appShell = document.querySelector('.app-shell');
  var $sideLinks = document.querySelectorAll('.side-link');
  var DASH_ROUTES = ['folders', 'photos', 'videos', 'files', 'account', 'projects', 'pricing', 'trash'];

  // 沒登入的人能看的後台分頁只有方案頁。資料夾、照片、影片、檔案、垃圾桶、帳戶
  // 都是「你自己的東西」:沒登入就沒有東西可看,以前卻照樣讓人進去,
  // 還能按「新增相簿」這類按鈕 (按了才被伺服器擋)。
  var PUBLIC_DASH_ROUTES = ['pricing'];
  function isPrivateRoute(route) {
    return DASH_ROUTES.indexOf(route) >= 0 && PUBLIC_DASH_ROUTES.indexOf(route) < 0;
  }
  // 「確定是訪客」:沒有登入資料、沒有 token、登入服務也不是正在換新 token。
  // 有 token 但還沒驗完的人先放行,/api/me 回 401 時 applyLoggedOut 會把他送回首頁。
  function isGuest() {
    return !currentUser && !getToken() && !sdkBusy();
  }

  function routeFromPath() {
    var seg = (location.pathname.split('/')[1] || '').toLowerCase();
    return DASH_ROUTES.indexOf(seg) >= 0 ? seg : 'home';
  }

  function setMode(dashboard) {
    document.body.classList.toggle('mode-dashboard', dashboard);
    document.body.classList.toggle('mode-landing', !dashboard);
  }

  function setActiveSide(route) {
    for (var i = 0; i < $sideLinks.length; i++) {
      $sideLinks[i].classList.toggle('active', $sideLinks[i].dataset.route === route);
    }
  }

  function toggleUploadZone(show) {
    var dz = document.getElementById('dropzone');
    var uo = document.getElementById('uploadOptions');
    if (dz) dz.hidden = !show;
    if (uo) uo.hidden = !show;
  }

  function navigate(route, push) {
    if ($appShell) $appShell.classList.remove('sidebar-open');

    // Home: 登入的電腦使用者進後台;訪客不分裝置都看首頁。
    // 這個判斷要跟 index.html 的開機腳本一致,第一次畫面才不會跳。
    if (route === 'home') {
      if (push !== false && location.pathname !== '/') history.pushState({}, '', '/');
      if (currentUser && window.matchMedia('(min-width: 761px)').matches) {
        navigate('account', false);
        return;
      }
      setMode(false);
      document.body.classList.remove('page-pricing');
      setActiveSide(null);
      toggleUploadZone(true);
      switchTab(currentTab && currentTab !== 'account' ? currentTab : 'files');
      return;
    }

    // Dashboard pages
    if (DASH_ROUTES.indexOf(route) < 0) route = 'folders';
    if (isPrivateRoute(route) && isGuest()) {
      // 直接打網址或按上一頁進來的 (push === false) 網址列還停在那一頁,要改回首頁
      if (push === false && location.pathname !== '/') history.replaceState({}, '', '/');
      navigate('home', push);
      toast(window.t ? window.t('Please sign in first') : 'Please sign in first', true);
      // 自己點進來的人直接給登入視窗;開機時登入服務可能還沒載完,就只提示
      if (push !== false) startLogin(true);
      return;
    }
    setMode(true);
    // 方案頁是獨立的行銷頁:不套後台的殼 (側欄),用首頁的版型
    if (route === 'pricing') setMode(false);
    document.body.classList.toggle('page-pricing', route === 'pricing');
    if (push !== false && location.pathname !== '/' + route) {
      history.pushState({ route: route }, '', '/' + route);
    }
    setActiveSide(route);
    toggleUploadZone(route !== 'account' && route !== 'pricing' && route !== 'trash');
    if (route === 'account') {
      $filesSection.hidden = true;
      $albumsSection.hidden = true;
      $photosSection.hidden = true;
      $videosSection.hidden = true;
      $gallerySection.hidden = true;
      if ($projectsSection) $projectsSection.hidden = true;
      if ($pricingSection) $pricingSection.hidden = true;
      if ($trashSection) $trashSection.hidden = true;
      $accountSection.hidden = false;
      loadAccount();
    } else if (route === 'projects') {
      $filesSection.hidden = true;
      $albumsSection.hidden = true;
      $photosSection.hidden = true;
      $videosSection.hidden = true;
      $gallerySection.hidden = true;
      $accountSection.hidden = true;
      if ($pricingSection) $pricingSection.hidden = true;
      if ($trashSection) $trashSection.hidden = true;
      if ($projectsSection) $projectsSection.hidden = false;
      loadProjects();
    } else if (route === 'pricing') {
      $filesSection.hidden = true;
      $albumsSection.hidden = true;
      $photosSection.hidden = true;
      $videosSection.hidden = true;
      $gallerySection.hidden = true;
      $accountSection.hidden = true;
      if ($projectsSection) $projectsSection.hidden = true;
      if ($trashSection) $trashSection.hidden = true;
      if ($pricingSection) $pricingSection.hidden = false;
      loadPricing();
    } else if (route === 'trash') {
      $filesSection.hidden = true;
      $albumsSection.hidden = true;
      $photosSection.hidden = true;
      $videosSection.hidden = true;
      $gallerySection.hidden = true;
      $accountSection.hidden = true;
      if ($projectsSection) $projectsSection.hidden = true;
      if ($pricingSection) $pricingSection.hidden = true;
      if ($trashSection) $trashSection.hidden = false;
      loadTrash();
    } else {
      switchTab(route === 'folders' ? 'albums' : route);
    }
    syncDropTarget();
  }

  // Intercept all [data-route] links (side nav, logos, Home) for client-side routing
  var $routeEls = document.querySelectorAll('[data-route]');
  for (var _ri = 0; _ri < $routeEls.length; _ri++) {
    $routeEls[_ri].addEventListener('click', function (e) {
      e.preventDefault();
      navigate(this.dataset.route, true);
    });
  }
  var $enterDash = document.getElementById('enterDashboardBtn');
  if ($enterDash) $enterDash.addEventListener('click', function () { navigate('folders', true); });

  window.addEventListener('popstate', function () { navigate(routeFromPath(), false); });

  var $sidebarToggle = document.getElementById('sidebarToggle');
  var $sidebarBackdrop = document.getElementById('sidebarBackdrop');
  if ($sidebarToggle && $appShell) {
    $sidebarToggle.addEventListener('click', function () { $appShell.classList.toggle('sidebar-open'); });
  }
  if ($sidebarBackdrop && $appShell) {
    $sidebarBackdrop.addEventListener('click', function () { $appShell.classList.remove('sidebar-open'); });
  }
  var $uploadFab = document.getElementById('uploadFab');
  if ($uploadFab) {
    $uploadFab.addEventListener('click', function () {
      var fi = document.getElementById('fileInput');
      if (fi) fi.click();
    });
  }

  // Landing nav login/logout proxies (delegate to the canonical sidebar buttons)
  var $loginBtnLanding = document.getElementById('loginBtnLanding');
  var $logoutBtnLanding = document.getElementById('logoutBtnLanding');
  if ($loginBtnLanding) $loginBtnLanding.addEventListener('click', function () { $loginBtn.click(); });
  if ($logoutBtnLanding) $logoutBtnLanding.addEventListener('click', function () { $logoutBtn.click(); });

  // ── Account page ───────────────────────────────────────
  function loadAccount() {
    var fmt = function (n) { return (n || 0).toLocaleString(); };
    apiRequest('GET', '/api/user/storage', null, function (data) {
      if (!data) return;
      var t = document.getElementById('acctStorageText');
      var fmtQ = function (b) { return formatBytes(b).replace('.0 ', ' '); };
      if (t) t.textContent = data.unlimited
        ? fmtQ(data.usedBytes || 0) + ' / \u221e'
        : data.maxBytes
          ? fmtQ(data.usedBytes || 0) + ' / ' + fmtQ(data.maxBytes)
          : fmt(data.photoCount) + ' / ' + fmt(data.maxPhotos) + ' items';
      var pct = Math.min(data.usedPercent || 0, 100);
      var fill = document.getElementById('acctQuotaFill');
      if (fill) {
        fill.style.width = pct + '%';
        fill.className = 'quota-fill' + (pct >= 90 ? ' critical' : pct >= 75 ? ' warning' : '');
      }
      var tier = document.getElementById('acctTier');
      if (tier) { tier.textContent = data.tier; tier.className = 'quota-tier' + (data.isPremium ? ' premium' : ''); }
      var up = document.getElementById('acctUpgrade');
      if (up) up.hidden = !!data.isPremium;
      var promo = document.getElementById('acctPromo');
      if (promo) promo.hidden = !shouldOfferUpgrade(data);
    });
    apiRequest('GET', '/api/user/stats', null, function (s) {
      if (!s) return;
      var set = function (id, v) { var el = document.getElementById(id); if (el) el.textContent = fmt(v); };
      set('acctPhotos', s.photos);
      set('acctVideos', s.videos);
      set('acctFiles', s.files);
    });
    var em = document.getElementById('acctEmail');
    if (em) em.textContent = (currentUser && (currentUser.email || currentUser.name)) || 'Not logged in';
    loadRecentUploads();
  }

  var $acctThemeToggle = document.getElementById('acctThemeToggle');
  if ($acctThemeToggle && $themeToggle) {
    $acctThemeToggle.addEventListener('click', function () { $themeToggle.click(); });
  }
  var $acctLogout = document.getElementById('acctLogout');
  if ($acctLogout) $acctLogout.addEventListener('click', function () { $logoutBtn.click(); });
  var $acctUpgrade = document.getElementById('acctUpgrade');
  if ($acctUpgrade) $acctUpgrade.addEventListener('click', function () { $upgradeBtn.click(); });

  // ── Projects (multi-tenant admin) ──────────────────────
  var $projectsList = document.getElementById('projectsList');
  var $projectsAccountsView = document.getElementById('projectsAccountsView');
  var $projectsFilesView = document.getElementById('projectsFilesView');
  var $projectsGrid = document.getElementById('projectsGrid');
  var $projectsFilesTitle = document.getElementById('projectsFilesTitle');

  function fmtBytes(n) {
    n = n || 0;
    if (n < 1024) return n + ' B';
    var u = ['KB', 'MB', 'GB', 'TB'], i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(1) + ' ' + u[i];
  }

  function showProjectsView(filesMode) {
    if ($projectsAccountsView) $projectsAccountsView.hidden = !!filesMode;
    if ($projectsFilesView) $projectsFilesView.hidden = !filesMode;
  }

  function loadProjects() {
    showProjectsView(false);
    apiRequest('GET', '/api/admin/accounts', null, function (data) {
      if (!data) return;
      renderAccounts(data.accounts || []);
    });
  }

  function renderAccounts(accounts) {
    if (!$projectsList) return;
    $projectsList.innerHTML = '';
    if (!accounts.length) {
      var empty = document.createElement('div');
      empty.className = 'projects-empty';
      empty.textContent = window.t ? window.t('No projects yet') : 'No projects yet';
      $projectsList.appendChild(empty);
      return;
    }
    accounts.forEach(function (a) {
      var card = document.createElement('div');
      card.className = 'project-card';

      var main = document.createElement('div');
      main.className = 'project-main';
      var nm = document.createElement('div');
      nm.className = 'project-name';
      nm.textContent = a.name;
      var meta = document.createElement('div');
      meta.className = 'project-meta';
      meta.textContent = a.key_prefix + '… · ' + (a.file_count || 0) + ' · ' + fmtBytes(a.total_bytes);
      main.appendChild(nm); main.appendChild(meta);

      var actions = document.createElement('div');
      actions.className = 'project-actions';
      var viewBtn = document.createElement('button');
      viewBtn.className = 'btn'; viewBtn.textContent = window.t ? window.t('Files') : 'Files';
      viewBtn.addEventListener('click', function () { viewProjectFiles(a.id, a.name); });
      var rotBtn = document.createElement('button');
      rotBtn.className = 'btn'; rotBtn.textContent = window.t ? window.t('Rotate key') : 'Rotate key';
      rotBtn.addEventListener('click', function () { rotateKey(a.id, a.name); });
      var delBtn = document.createElement('button');
      delBtn.className = 'btn lightbox-action-danger'; delBtn.textContent = window.t ? window.t('Delete') : 'Delete';
      delBtn.addEventListener('click', function () { deleteProject(a.id, a.name, a.file_count || 0); });
      actions.appendChild(viewBtn); actions.appendChild(rotBtn); actions.appendChild(delBtn);

      card.appendChild(main); card.appendChild(actions);
      $projectsList.appendChild(card);
    });
  }

  function newProject() {
    promptDialog(window.t ? window.t('Project name') : 'Project name', { okLabel: window.t ? window.t('Create') : 'Create' }).then(function (name) {
      if (!name || !name.trim()) return;
      apiRequest('POST', '/api/admin/accounts', { name: name.trim() }, function (data) {
        if (!data || !data.key) return;
        showKeyModal(data.account ? data.account.name : name.trim(), data.key);
        loadProjects();
      });
    });
  }

  function rotateKey(id, name) {
    confirmDialog((window.t ? window.t('Rotate key — the old key stops working.') : 'Rotate key — the old key stops working.') + '\n' + name, { okLabel: window.t ? window.t('OK') : 'OK' }).then(function (ok) {
      if (!ok) return;
      apiRequest('POST', '/api/admin/accounts/' + encodeURIComponent(id) + '/rotate', {}, function (data) {
        if (!data || !data.key) return;
        showKeyModal(name, data.key);
      });
    });
  }

  function deleteProject(id, name, fileCount) {
    var msg = (window.t ? window.t('Delete project') : 'Delete project') + ' "' + name + '"?';
    if (fileCount > 0) msg += '\n' + fileCount + ' ' + (window.t ? window.t('files will be permanently deleted.') : 'files will be permanently deleted.');
    confirmDialog(msg).then(function (ok) {
      if (!ok) return;
      var url = '/api/admin/accounts/' + encodeURIComponent(id) + (fileCount > 0 ? '?force=1' : '');
      apiRequest('DELETE', url, null, function () { loadProjects(); });
    });
  }

  function viewProjectFiles(id, name) {
    showProjectsView(true);
    if ($projectsFilesTitle) $projectsFilesTitle.textContent = name;
    if ($projectsGrid) $projectsGrid.innerHTML = '';
    apiRequest('GET', '/api/admin/files?account=' + encodeURIComponent(id) + '&limit=500', null, function (files) {
      if (!Array.isArray(files) || !$projectsGrid) return;
      if (!files.length) {
        var e = document.createElement('div'); e.className = 'projects-empty';
        e.textContent = window.t ? window.t('No files yet') : 'No files yet';
        $projectsGrid.appendChild(e); return;
      }
      files.forEach(function (f) {
        var a = document.createElement('a');
        a.className = 'project-file';
        a.href = '/f/' + f.id; a.target = '_blank'; a.rel = 'noopener';
        a.title = f.filename || '';
        var isMedia = f.media_type === 'photo' || f.media_type === 'video';
        if (isMedia && f.status === 'ready') {
          var img = document.createElement('img');
          img.loading = 'lazy'; img.src = '/photos/' + f.id + '/thumb.webp'; img.alt = f.filename || '';
          a.appendChild(img);
        } else {
          var box = document.createElement('div'); box.className = 'project-file-doc';
          box.textContent = f.filename || 'file';
          a.appendChild(box);
        }
        $projectsGrid.appendChild(a);
      });
    });
  }

  function showKeyModal(name, key) {
    var modal = document.getElementById('keyModal');
    var keyEl = document.getElementById('keyModalKey');
    var snip = document.getElementById('keyModalSnippet');
    var title = document.getElementById('keyModalTitle');
    if (!modal) return;
    if (title) title.textContent = (name || '') + ' — ' + (window.t ? window.t('API key — shown once') : 'API key — shown once');
    if (keyEl) keyEl.textContent = key;
    if (snip) snip.textContent = 'POKKIT_URL=' + window.location.origin + '\nPOKKIT_KEY=' + key;
    modal.hidden = false;
  }

  var $newProjectBtn = document.getElementById('newProjectBtn');
  if ($newProjectBtn) $newProjectBtn.addEventListener('click', newProject);
  var $projectsBack = document.getElementById('projectsBack');
  if ($projectsBack) $projectsBack.addEventListener('click', function () { showProjectsView(false); });
  var $keyModalClose = document.getElementById('keyModalClose');
  if ($keyModalClose) $keyModalClose.addEventListener('click', function () {
    var m = document.getElementById('keyModal'); if (m) m.hidden = true;
  });
  var $keyModalCopy = document.getElementById('keyModalCopy');
  if ($keyModalCopy) $keyModalCopy.addEventListener('click', function () {
    var k = document.getElementById('keyModalKey');
    if (k && navigator.clipboard) navigator.clipboard.writeText(k.textContent).then(function () {
      toast(window.t ? window.t('Copied!') : 'Copied!');
    });
  });

  // Reveal the admin-only Projects nav when the signed-in caller is an admin.
  function showAdminLinks(me) {
    var isAdmin = !!(me && me.isAdmin);
    var nav = document.getElementById('projectsNav');
    if (nav) nav.hidden = !isAdmin;
    var adminNav = document.getElementById('adminNav');
    if (adminNav) adminNav.hidden = !(isAdmin && !SELF_HOST); // 會員管理:自架沒有會員
  }

  function checkAdmin() {
    apiRequest('GET', '/api/me', null, function (me) {
      showAdminLinks(me);
    });
  }

  // ── Grid sort + size controls ──────────────────────────
  var GRID_SIZE_KEY = 'pokkit_grid_size';
  // 2026-12-20 預設改「上傳 新→舊」:剛傳的、再丟一次找到的,在哪台電腦打開都排最上面。
  // 換新的 key:舊 key 是每次開頁都自動寫進去的預設值,不是使用者挑的。
  var GRID_SORT_KEY = 'pokkit_grid_sort_v2';
  var DEFAULT_GRID_SORT = 'uploaded-desc';
  // 'taken-desc' | 'taken-asc' | 'uploaded-desc' | 'uploaded-asc'
  var VALID_SORTS = ['taken-desc', 'taken-asc', 'uploaded-desc', 'uploaded-asc'];
  var gridSort = (function () {
    var v = localStorage.getItem(GRID_SORT_KEY);
    if (VALID_SORTS.indexOf(v) !== -1) return v;
    return DEFAULT_GRID_SORT;
  })();
  function gridSortOrder() { return gridSort.slice(gridSort.indexOf('-') + 1); }
  function gridSortBy() { return gridSort.slice(0, gridSort.indexOf('-')); }
  function gridSortQuery() { return '&order=' + gridSortOrder() + '&sort=' + gridSortBy(); }

  function applyGridSize(px) {
    document.documentElement.style.setProperty('--grid-min', px + 'px');
    localStorage.setItem(GRID_SIZE_KEY, px);
    var btns = document.querySelectorAll('.grid-size-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('active', btns[i].dataset.size === String(px));
    }
  }

  // 一批檔案陸續回來時只重載一次
  var reloadGridTimer = null;
  function reloadGridSoon() {
    clearTimeout(reloadGridTimer);
    reloadGridTimer = setTimeout(reloadCurrentGrid, 800);
  }

  function reloadCurrentGrid() {
    if (currentAlbumId && !$gallerySection.hidden) { openAlbum(currentAlbumId, currentAlbumName); return; }
    if (currentTab === 'photos') loadAllPhotos();
    else if (currentTab === 'videos') loadVideos();
  }

  function applyGridSort(mode, reload) {
    gridSort = VALID_SORTS.indexOf(mode) !== -1 ? mode : DEFAULT_GRID_SORT;
    localStorage.setItem(GRID_SORT_KEY, gridSort);
    var sels = document.querySelectorAll('.grid-sort');
    for (var i = 0; i < sels.length; i++) sels[i].value = gridSort;
    if (reload) reloadCurrentGrid();
  }

  applyGridSize(parseInt(localStorage.getItem(GRID_SIZE_KEY), 10) || 150);
  applyGridSort(gridSort, false);

  var _sizeBtns = document.querySelectorAll('.grid-size-btn');
  for (var _gz = 0; _gz < _sizeBtns.length; _gz++) {
    _sizeBtns[_gz].addEventListener('click', function () { applyGridSize(parseInt(this.dataset.size, 10)); });
  }
  var _sortSels = document.querySelectorAll('.grid-sort');
  for (var _gs = 0; _gs < _sortSels.length; _gs++) {
    _sortSels[_gs].addEventListener('change', function () { applyGridSort(this.value, true); });
  }

  // ── Albums ─────────────────────────────────────────────
  $newAlbumBtn.addEventListener('click', function () {
    promptDialog(window.t ? window.t('Album name') : 'Album name', { okLabel: window.t ? window.t('Create') : 'Create' }).then(function (albumName) {
      if (!albumName || !albumName.trim()) return;
      apiRequest('POST', '/api/albums', { name: albumName.trim() }, function () {
        loadAlbums();
      });
    });
  });

  // 一批檔案陸續傳完時只重抓一次相簿列表
  var albumsRefreshTimer = null;
  function refreshAlbumsSoon() {
    clearTimeout(albumsRefreshTimer);
    albumsRefreshTimer = setTimeout(function () {
      if (!$albumsSection.hidden) loadAlbums();
    }, 600);
  }

  function loadAlbums() {
    apiRequest('GET', '/api/albums', null, function (albums) {
      renderAlbums(albums);
    });
  }

  var allAlbums = [];

  function renderAlbums(albums) {
    allAlbums = albums || [];
    // 最上層只放沒有被收進資料夾的相簿
    albums = allAlbums.filter(function (a) { return !a.parent_id; });
    $albumGrid.innerHTML = '';
    if (!albums || albums.length === 0) {
      $albumGrid.innerHTML = '<div class="empty-state"><div class="empty-state-icon">~</div><div class="empty-state-text">No albums yet</div></div>';
      return;
    }
    for (var i = 0; i < albums.length; i++) {
      addAlbumCard(albums[i]);
    }
  }

  function addAlbumCard(album, container) {
    var card = document.createElement('div');
    card.className = 'album-card';

    var cover = document.createElement('div');
    cover.className = 'album-cover';
    if (album.cover_file_id) {
      var img = document.createElement('img');
      img.src = '/photos/' + album.cover_file_id + '/thumb.webp';
      img.alt = album.name;
      img.loading = 'lazy';
      cover.appendChild(img);
    } else {
      var empty = document.createElement('div');
      empty.className = 'album-cover-empty';
      empty.textContent = album.name.charAt(0).toUpperCase();
      cover.appendChild(empty);
    }

    // ⋮ menu button
    var menuBtn = document.createElement('button');
    menuBtn.className = 'album-card-menu-btn';
    menuBtn.textContent = '\u22EE';
    menuBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      closeAllDropdowns();
      dropdown.classList.toggle('open');
    });

    // Dropdown menu
    var dropdown = document.createElement('div');
    dropdown.className = 'dropdown-menu';

    var renameItem = document.createElement('button');
    renameItem.className = 'dropdown-item';
    renameItem.textContent = 'Rename';
    renameItem.addEventListener('click', function (e) {
      e.stopPropagation();
      closeAllDropdowns();
      renameAlbum(album.id, album.name);
    });

    var deleteItem = document.createElement('button');
    deleteItem.className = 'dropdown-item dropdown-item-danger';
    deleteItem.textContent = 'Delete';
    deleteItem.addEventListener('click', function (e) {
      e.stopPropagation();
      closeAllDropdowns();
      deleteAlbum(album.id, album.name);
    });

    var moveItem = document.createElement('button');
    moveItem.className = 'dropdown-item';
    moveItem.textContent = window.t ? window.t('Move to folder') : 'Move to folder';
    moveItem.addEventListener('click', function (e) {
      e.stopPropagation();
      closeAllDropdowns();
      moveAlbumToFolder(album);
    });

    dropdown.appendChild(renameItem);
    dropdown.appendChild(moveItem);
    dropdown.appendChild(deleteItem);

    var info = document.createElement('div');
    info.className = 'album-info';
    var nameDiv = document.createElement('div');
    nameDiv.className = 'album-name';
    nameDiv.textContent = album.name;
    var meta = document.createElement('div');
    meta.className = 'album-meta';
    meta.textContent = (album.photo_count || 0) + ' photos' + (album.child_count ? ' \u00b7 ' + album.child_count + ' ' + (window.t ? window.t('albums') : 'albums') : '');
    info.appendChild(nameDiv);
    info.appendChild(meta);

    card.appendChild(cover);
    card.appendChild(menuBtn);
    card.appendChild(dropdown);
    card.appendChild(info);

    card.addEventListener('click', function () {
      peekAlbum(album);
    });
    makeAlbumDropTarget(card, album);

    (container || $albumGrid).appendChild(card);
  }

  // ── 資料夾預覽視窗 ────────────────────────────────────
  // 點卡片先看裡面有什麼;在視窗裡點「開啟」或點照片才真的進去。
  var PEEK_LIMIT = 60;
  var peekedAlbum = null;
  var $albumPeek = document.getElementById('albumPeek');

  function closeAlbumPeek() {
    peekedAlbum = null;
    var modal = document.getElementById('albumPeek');
    if (modal) modal.hidden = true;
  }

  function enterPeekedAlbum() {
    var album = peekedAlbum;
    if (!album) return;
    closeAlbumPeek();
    openAlbum(album.id, album.name);
  }

  function renderAlbumPeek(data) {
    var body = document.getElementById('albumPeekBody');
    body.innerHTML = '';
    var children = data.children || [];
    if (children.length) {
      var subs = document.createElement('div');
      subs.className = 'album-peek-subs';
      children.forEach(function (child) {
        var chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'btn album-peek-sub';
        chip.textContent = child.name + ' \u00b7 ' + (child.photo_count || 0);
        chip.addEventListener('click', function () { peekAlbum(child); });
        subs.appendChild(chip);
      });
      body.appendChild(subs);
    }
    var photos = (data.photos || []).filter(function (ph) { return ph.status === 'ready'; });
    if (!photos.length && !children.length) {
      var empty = document.createElement('div');
      empty.className = 'album-peek-empty';
      empty.textContent = window.t ? window.t('Nothing here yet') : 'Nothing here yet';
      body.appendChild(empty);
      return;
    }
    var grid = document.createElement('div');
    grid.className = 'album-peek-grid';
    photos.forEach(function (ph) {
      var img = document.createElement('img');
      img.src = '/photos/' + ph.id + '/thumb.webp';
      img.alt = ph.filename || '';
      img.loading = 'lazy';
      img.draggable = false;
      grid.appendChild(img);
    });
    grid.addEventListener('click', enterPeekedAlbum);
    body.appendChild(grid);
  }

  function peekAlbum(album) {
    if (!$albumPeek) { openAlbum(album.id, album.name); return; }
    peekedAlbum = album;
    document.getElementById('albumPeekTitle').textContent = album.name;
    document.getElementById('albumPeekCount').textContent = (album.photo_count || 0) + ' photos';
    var body = document.getElementById('albumPeekBody');
    body.innerHTML = '';
    var loading = document.createElement('div');
    loading.className = 'album-peek-grid';
    fillGridSkeletons(loading);
    body.appendChild(loading);
    $albumPeek.hidden = false;
    apiRequest('GET', '/api/albums/' + album.id + '?limit=' + PEEK_LIMIT + gridSortQuery(), null, function (data) {
      if (peekedAlbum !== album || !data) return;
      renderAlbumPeek(data);
    });
  }

  if ($albumPeek) {
    document.getElementById('albumPeekOpen').addEventListener('click', enterPeekedAlbum);
    document.getElementById('albumPeekClose').addEventListener('click', closeAlbumPeek);
    $albumPeek.addEventListener('click', function (e) { if (e.target === $albumPeek) closeAlbumPeek(); });
    document.addEventListener('keydown', function (e) {
      if (!$albumPeek.hidden && e.key === 'Escape') closeAlbumPeek();
    });
  }

  // 收進資料夾:列出可以當資料夾的最上層相簿,點一個
  function moveAlbumToFolder(album) {
    if (album.child_count) {
      toast(window.t ? window.t('This album already holds other albums') : 'This album already holds other albums', true);
      return;
    }
    var options = allAlbums.filter(function (a) { return !a.parent_id && a.id !== album.id; });
    var labels = [window.t ? window.t('Top level') : 'Top level'];
    for (var i = 0; i < options.length; i++) labels.push(options[i].name);
    chooseDialog(window.t ? window.t('Move to folder') : 'Move to folder', labels).then(function (n) {
      if (n === null) return;
      var parentId = n === 0 ? null : options[n - 1].id;
      apiRequest('PUT', '/api/albums/' + album.id, { parent_id: parentId }, function () {
        toast(window.t ? window.t('Moved') : 'Moved');
        if (currentAlbumId) openAlbum(currentAlbumId, currentAlbumName);
        else loadAlbums();
      });
    });
  }

  // ── Album Actions ──────────────────────────────────────

  function closeAllDropdowns() {
    var menus = document.querySelectorAll('.dropdown-menu.open');
    for (var i = 0; i < menus.length; i++) menus[i].classList.remove('open');
  }

  document.addEventListener('click', closeAllDropdowns);

  function renameAlbum(id, currentName) {
    promptDialog(window.t ? window.t('Rename album') : 'Rename album', { value: currentName, okLabel: window.t ? window.t('Rename') : 'Rename' }).then(function (newName) {
      if (!newName || !newName.trim() || newName.trim() === currentName) return;
      apiRequest('PUT', '/api/albums/' + id, { name: newName.trim() }, function () {
        toast(window.t ? window.t('Renamed') : 'Renamed');
        if (currentAlbumId === id) {
          currentAlbumName = newName.trim();
          $galleryTitle.textContent = currentAlbumName;
          syncDropTarget();
        }
        loadAlbums();
      });
    });
  }

  function deleteAlbum(id, name) {
    confirmDialog((window.t ? window.t('Delete album') : 'Delete album') + ' \u300c' + name + '\u300d?\n' + (window.t ? window.t('Photos will be kept.') : 'Photos will be kept.')).then(function (ok) {
    if (!ok) return;
    apiRequest('DELETE', '/api/albums/' + id, null, function () {
      toast('Album deleted');
      if (currentAlbumId === id) {
        currentAlbumId = null;
        currentAlbumName = '';
        $gallerySection.hidden = true;
        $albumsSection.hidden = false;
        syncDropTarget();
      }
      loadAlbums();
    });
    });
  }

  // ── Gallery (photos inside album) ─────────────────────
  var currentAlbumParentId = null;

  // 打開資料夾時,裡面的相簿排在照片上面
  function renderSubAlbums(children) {
    var grid = document.getElementById('subAlbumGrid');
    if (!grid) {
      grid = document.createElement('div');
      grid.id = 'subAlbumGrid';
      grid.className = 'album-grid sub-album-grid';
      $photoGrid.parentNode.insertBefore(grid, $photoGrid);
    }
    grid.innerHTML = '';
    grid.hidden = children.length === 0;
    for (var i = 0; i < children.length; i++) addAlbumCard(children[i], grid);
  }

  function openAlbum(albumId, albumName) {
    currentAlbumId = albumId;
    currentAlbumName = albumName;
    $albumsSection.hidden = true;
    $gallerySection.hidden = false;
    $galleryTitle.textContent = albumName;
    $galleryCount.textContent = '';
    syncDropTarget();
    $photoGrid.innerHTML = '';
    fillGridSkeletons($photoGrid);
    renderSubAlbums([]);
    apiRequest('GET', '/api/albums/' + albumId + '?limit=1', null, function (data) {
      if (currentAlbumId !== albumId || !data) return;
      currentAlbumParentId = data.parent_id || null;
      renderSubAlbums(data.children || []);
    });

    // Reset scroll state
    galleryOffset = 0;
    galleryHasMore = true;
    galleryLoading = false;
    galleryPhotos = [];
    if (galleryScrollLoader) { galleryScrollLoader.destroy(); galleryScrollLoader = null; }

    loadGalleryPage();
  }

  function loadGalleryPage() {
    if (galleryLoading || !galleryHasMore) return;
    galleryLoading = true;

    var url = '/api/albums/' + currentAlbumId + '?limit=' + GALLERY_PAGE_SIZE + '&offset=' + galleryOffset + gridSortQuery();
    var xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    setAuthHeader(xhr);
    xhr.addEventListener('load', function () {
      galleryLoading = false;
      if (galleryOffset === 0) clearGridSkeletons($photoGrid);
      if (xhr.status < 200 || xhr.status >= 300) return;
      var data;
      try { data = JSON.parse(xhr.responseText); } catch (_) { return; }
      if (!data) return;

      var photos = data.photos || [];
      // Deduplicate by ID
      var seen = {};
      for (var j = 0; j < galleryPhotos.length; j++) {
        seen[galleryPhotos[j].id] = true;
      }
      var newPhotos = photos.filter(function (p) {
        if (seen[p.id]) return false;
        seen[p.id] = true;
        return true;
      });

      for (var i = 0; i < newPhotos.length; i++) {
        galleryPhotos.push(newPhotos[i]);
        addPhotoCell(newPhotos[i], galleryPhotos.length - 1);
      }

      $galleryCount.textContent = galleryPhotos.length + ' photos';
      galleryOffset += photos.length;

      // Empty state check before scroll loader logic
      if (galleryOffset === 0 && galleryPhotos.length === 0) {
        $photoGrid.innerHTML = '<div class="empty-state"><div class="empty-state-icon">~</div><div class="empty-state-text">No photos yet \u2014 drop images to upload</div></div>';
        return;
      }

      if (photos.length < GALLERY_PAGE_SIZE) {
        galleryHasMore = false;
        if (galleryScrollLoader) { galleryScrollLoader.destroy(); galleryScrollLoader = null; }
      } else if (!galleryScrollLoader) {
        galleryScrollLoader = createScrollLoader($photoGrid, loadGalleryPage);
      } else {
        galleryScrollLoader.bump();
      }
    });
    xhr.addEventListener('error', function () {
      galleryLoading = false;
      if (galleryOffset === 0) clearGridSkeletons($photoGrid);
    });
    xhr.send();
  }

  $backToAlbums.addEventListener('click', function () {
    if (galleryScrollLoader) { galleryScrollLoader.destroy(); galleryScrollLoader = null; }
    // 在資料夾裡的相簿,返回就回到那個資料夾
    if (currentAlbumParentId) {
      var parent = allAlbums.filter(function (a) { return a.id === currentAlbumParentId; })[0];
      if (parent) { openAlbum(parent.id, parent.name); return; }
    }
    $gallerySection.hidden = true;
    $albumsSection.hidden = false;
    currentAlbumId = null;
    currentAlbumName = '';
    syncDropTarget();
    loadAlbums();
  });

  $galleryRename.addEventListener('click', function () {
    if (currentAlbumId) renameAlbum(currentAlbumId, currentAlbumName);
  });

  $galleryDelete.addEventListener('click', function () {
    if (currentAlbumId) deleteAlbum(currentAlbumId, currentAlbumName);
  });

  function renderPhotoGrid() {
    $photoGrid.innerHTML = '';
    if (galleryPhotos.length === 0) {
      $photoGrid.innerHTML = '<div class="empty-state"><div class="empty-state-icon">~</div><div class="empty-state-text">No photos yet \u2014 drop images to upload</div></div>';
      return;
    }
    for (var i = 0; i < galleryPhotos.length; i++) {
      addPhotoCell(galleryPhotos[i], i);
    }
    // Re-attach scroll sentinel if more pages remain
    if (galleryHasMore && galleryScrollLoader) {
      $photoGrid.appendChild(galleryScrollLoader.sentinel);
    }
  }

  function addPhotoCell(photo, index) {
    var cell = document.createElement('div');
    cell.className = 'photo-cell';
    cell.dataset.id = photo.id;

    // Checkbox for multi-select
    var checkbox = document.createElement('div');
    checkbox.className = 'photo-checkbox';
    cell.appendChild(checkbox);

    if (photo.status === 'ready') {
      var img = document.createElement('img');
      img.src = '/photos/' + photo.id + '/thumb.webp';
      img.alt = photo.filename;
      img.loading = 'lazy';
      cell.appendChild(img);

      // Video overlay: play icon + duration badge
      if (isVideoEntry(photo)) {
        var playIcon = document.createElement('div');
        playIcon.className = 'video-play-icon';
        cell.appendChild(playIcon);
        if (photo.duration) {
          var dur = document.createElement('div');
          dur.className = 'video-duration';
          dur.textContent = formatDuration(photo.duration);
          cell.appendChild(dur);
        }
      }

      // Hover action buttons
      var actions = document.createElement('div');
      actions.className = 'photo-actions';

      var coverBtn = document.createElement('button');
      coverBtn.className = 'photo-action-btn';
      coverBtn.innerHTML = '&#9733;';
      coverBtn.title = 'Set as cover';
      coverBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (selectMode) return;
        setAlbumCover(photo.id);
      });

      var delBtn = document.createElement('button');
      delBtn.className = 'photo-action-btn danger';
      delBtn.innerHTML = '&#10005;';
      delBtn.title = 'Delete';
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (selectMode) return;
        deletePhoto(photo.id);
      });

      actions.appendChild(coverBtn);
      actions.appendChild(delBtn);
      cell.appendChild(actions);
    } else {
      var overlay = document.createElement('div');
      overlay.className = 'processing-overlay';
      var spinner = document.createElement('div');
      spinner.className = 'processing-spinner';
      overlay.appendChild(spinner);
      cell.appendChild(overlay);
      pollPhotoStatus(photo.id);
    }

    cell.addEventListener('click', function () {
      if (selectMode) {
        togglePhotoSelection(photo.id, cell);
        return;
      }
      if (photo.status === 'ready') {
        var liveIndex = galleryPhotos.indexOf(photo);
        if (liveIndex === -1) return;
        openLightbox(liveIndex);
      }
    });

    $photoGrid.appendChild(cell);
  }

  // ── Photo Actions ──────────────────────────────────────

  // 刪除的唯一出口: 三個格線的 DOM cell + 三份資料陣列一起拿掉。
  // 真錯 (2026-11-03): 燈箱刪除只重畫相簿格線, Photos/Videos 分頁的 cell
  // 留在牆上 → 軟刪除讓縮圖立刻 404 = 死圖; 而且殘留 cell 的舊 index
  // 讓「點 A 圖開出 B 圖」。前端畫面必須跟伺服器同一個真相。
  function removePhotoEverywhere(id) {
    [$allPhotoGrid, $videoGrid, $photoGrid].forEach(function (grid) {
      if (!grid) return;
      var cell = grid.querySelector('[data-id="' + id + '"]');
      if (!cell) return;
      // 月份標題跟著清: cell 走了之後, 前面的標題若直接貼著下一個標題
      // (或後面沒東西了) 就是空月份
      var prev = cell.previousElementSibling;
      var next = cell.nextElementSibling;
      cell.remove();
      if (prev && prev.classList.contains('photo-month-header') &&
          (!next || next.classList.contains('photo-month-header'))) {
        prev.remove();
      }
    });
    var byId = function (p) { return p.id !== id; };
    allPhotos = allPhotos.filter(byId);
    videosData = videosData.filter(byId);
    // galleryPhotos 常常是 allPhotos/videosData 的同一份參考 — filter 已產新
    // 陣列, 這裡無論如何都要重指一次, 燈箱導航才拿得到正確的集合
    galleryPhotos = galleryPhotos.filter(byId);
    if (foundPhotos) foundPhotos = foundPhotos.filter(byId);
    delete processingIds[id];
  }

  function deletePhoto(id) {
    confirmDialog(window.t ? window.t('Delete this photo?') : 'Delete this photo?').then(function (ok) {
      if (!ok) return;
      apiRequest('DELETE', '/files/' + id, null, function (r) {
        toast(r && r.trashed ? (window.t ? window.t('Moved to trash') : 'Moved to trash') : 'Deleted');
        removePhotoEverywhere(id);
        $galleryCount.textContent = galleryPhotos.length + ' photos';
        scheduleStatsRefresh();
      });
    });
  }

  function setAlbumCover(photoId) {
    if (!currentAlbumId) return;
    apiRequest('PUT', '/api/albums/' + currentAlbumId, { cover_file_id: photoId }, function () {
      toast('Cover set');
    });
  }

  // ── Processing Poll (shared, batched) ─────────────────
  // One timer for the whole page: each tick asks the server for the status of
  // every still-processing item in a single request, instead of spinning up a
  // separate 2s interval per upload (which floods the server on big batches).
  // ── Trash page ──
  function loadTrash() {
    var box = document.getElementById('trashList');
    if (!box) return;
    box.innerHTML = '';
    apiRequest('GET', '/api/trash', null, function (items) {
      if (!items) return;
      if (!items.length) {
        box.innerHTML = '<div class="empty-state"><div class="empty-state-text">' +
          (window.t ? window.t('Trash is empty') : 'Trash is empty') + '</div></div>';
        return;
      }
      items.forEach(function (f) {
        var row = document.createElement('div');
        row.className = 'account-recent-row';
        var name = document.createElement('span');
        name.className = 'account-recent-name';
        name.textContent = f.filename;
        name.title = f.filename;
        var meta = document.createElement('span');
        meta.className = 'account-recent-size';
        meta.textContent = formatBytes(f.size || 0) + ' · ' + formatDate(f.deleted_at);
        var restoreBtn = document.createElement('button');
        restoreBtn.className = 'btn account-recent-copy';
        restoreBtn.textContent = window.t ? window.t('Restore') : 'Restore';
        restoreBtn.addEventListener('click', function () {
          apiRequest('POST', '/api/trash/' + f.id + '/restore', {}, function (r) {
            if (r && r.ok) { toast(window.t ? window.t('Restored') : 'Restored'); loadTrash(); loadStats(); }
          });
        });
        var purgeBtn = document.createElement('button');
        purgeBtn.className = 'btn btn-danger account-recent-copy';
        purgeBtn.textContent = window.t ? window.t('Delete forever') : 'Delete forever';
        purgeBtn.addEventListener('click', function () {
          confirmDialog(window.t ? window.t('Delete forever? This cannot be undone.') : 'Delete forever? This cannot be undone.', { okLabel: window.t ? window.t('Delete forever') : 'Delete forever' }).then(function (ok) {
            if (!ok) return;
            apiRequest('DELETE', '/api/trash/' + f.id, null, function (r) {
              if (r && r.ok) { loadTrash(); loadStats(); }
            });
          });
        });
        row.appendChild(name); row.appendChild(meta); row.appendChild(restoreBtn); row.appendChild(purgeBtn);
        box.appendChild(row);
      });
    });
  }
  (function bindTrash() {
    var btn = document.getElementById('emptyTrashBtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      confirmDialog(window.t ? window.t('Empty trash? Everything in it is deleted forever.') : 'Empty trash? Everything in it is deleted forever.', { okLabel: window.t ? window.t('Empty trash') : 'Empty trash' }).then(function (ok) {
        if (!ok) return;
        apiRequest('DELETE', '/api/trash', null, function (r) {
          if (r && r.ok) { toast((window.t ? window.t('Trash emptied') : 'Trash emptied')); loadTrash(); loadStats(); }
        });
      });
    });
  })();

  // ── Onboarding tour (onboarding-kit vanilla build, vendored) ──
  var TOUR_DONE_KEY = 'pokkit_tour_done';
  function tourSteps() {
    var T = function (k) { return window.t ? window.t(k) : k; };
    return [
      { title: T('Welcome to Pokkit 👋'), body: T('30 seconds to meet your personal cloud.') },
      { sel: '[data-tour="upload"]', title: T('Drop anything here'), body: T('Photos and videos land in your library; every file gets a share link.') },
      { sel: '[data-tour="photos"]', title: T('Your photo library'), body: T('Browse everything by month — the timeline reads the photo\u2019s real capture date.') },
      { sel: '[data-tour="folders"]', title: T('Albums'), body: T('Organize into albums, then hit Share — one link anyone can open, no app needed.') },
      { sel: '[data-tour="trash"]', title: T('Deleted \u2260 gone'), body: T('Anything you delete waits in Trash for 30 days before it\u2019s really gone.') },
      { sel: '[data-tour="quota"]', title: T('Your storage'), body: T('Keep an eye on your space here. Free starts you at 2GB.') },
      { title: T('That\u2019s it \ud83c\udf89'), body: T('Drop your first file and see for yourself.') },
    ];
  }
  function startTour() {
    if (typeof OnboardTour === 'undefined') return;
    var T = function (k) { return window.t ? window.t(k) : k; };
    OnboardTour.start(tourSteps(), {
      labels: { next: T('Next'), prev: T('Back'), skip: T('Skip'), done: T('Done') },
      onClose: function () { localStorage.setItem(TOUR_DONE_KEY, '1'); },
    });
  }
  (function bindTourReplay() {
    var btn = document.getElementById('acctTourBtn');
    if (btn) btn.addEventListener('click', function () {
      navigate('home', false);
      setTimeout(startTour, 350);
    });
  })();

  // ── PWA: register the no-cache service worker (installability only) ──
  if ('serviceWorker' in navigator) {
    try { navigator.serviceWorker.register('/sw.js'); } catch (_) { /* non-secure context etc. */ }
  }

  // ── Recent uploads (account dashboard) ──
  function loadRecentUploads() {
    var box = document.getElementById('acctRecent');
    if (!box || !getToken()) return;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/files?limit=8&offset=0');
    setAuthHeader(xhr);
    xhr.addEventListener('load', function () {
      if (xhr.status !== 200) return;
      var files; try { files = JSON.parse(xhr.responseText); } catch (_) { return; }
      if (!files || !files.length) return;
      box.innerHTML = '';
      files.forEach(function (f) {
        var row = document.createElement('div');
        row.className = 'account-recent-row';
        var name = document.createElement('span');
        name.className = 'account-recent-name';
        name.textContent = f.filename;
        name.title = f.filename;
        var size = document.createElement('span');
        size.className = 'account-recent-size';
        size.textContent = formatBytes(f.size || 0);
        var btn = document.createElement('button');
        btn.className = 'btn account-recent-copy';
        btn.textContent = window.t ? window.t('Copy link') : 'Copy link';
        btn.addEventListener('click', function () {
          navigator.clipboard.writeText(location.origin + '/f/' + f.id).then(function () {
            toast(window.t ? window.t('Link copied') : 'Link copied');
          });
        });
        row.appendChild(name); row.appendChild(size); row.appendChild(btn);
        box.appendChild(row);
      });
    });
    xhr.send();
  }

  // ── Pricing page ──
  // ── 方案的數字:首頁頂部、方案頁標題、兩張卡都吃同一份 /api/tiers ──
  var lastTiers = null;
  function fillPlanNumbers(tiers) {
    if (!tiers) return;
    lastTiers = tiers;
    var mo = window.t ? window.t('/mo') : '/mo';
    function set(id, text) {
      var el = document.getElementById(id);
      if (el) el.textContent = text;
    }
    if (tiers.free) {
      set('priceFreeAmount', tiers.free.maxGB + 'GB');
      set('heroFreeGB', tiers.free.maxGB + ' GB');
      set('pricingHeadFree', tiers.free.maxGB + ' GB');
    }
    if (tiers.pro) {
      var price = 'NT$' + (tiers.pro.priceNTD || 399) + mo;
      set('priceProAmount', price + ' · ' + tiers.pro.maxGB + 'GB');
      set('heroProGB', tiers.pro.maxGB + ' GB');
      set('heroProPrice', price);
      set('pricingHeadPro', tiers.pro.maxGB + ' GB');
      set('pricingHeadPrice', price);
    }
  }
  apiRequest('GET', '/api/tiers', null, fillPlanNumbers);
  document.addEventListener('pokkit:langchange', function () { fillPlanNumbers(lastTiers); });

  // ── 對比表:首頁和方案頁用同一份資料。每一格都是英文 key,中文在 i18n.js ──
  // Pokkit 那一欄只寫程式實際的行為;別寫「不壓縮」(相片庫的影片會轉成 1080p)。
  var COMPARE_ROWS = [
    { label: 'Steps to share', pokkit: 'Drop it in. The link is there when it finishes.', line: 'You have to be friends or in the same group first.', google: 'Upload, open Share, change the access setting, copy the link.' },
    { label: 'What the other person needs', pokkit: 'Nothing. Photos and videos open in the browser.', line: 'The LINE app.', google: 'If access was left restricted, they have to request it.' },
    { label: 'How long it stays up', pokkit: 'Member links stay up.', line: 'After a while it says the storage period has ended.', google: 'It stays up.' },
    { label: 'Password on a link', pokkit: 'Yes, built in', line: 'Not available', google: 'Not available' },
    { label: 'Choose when it expires', pokkit: 'Yes, from 1 hour to 30 days', line: 'Not available', google: 'Not on personal accounts' },
    { label: 'The link itself', pokkit: 'A short link', line: 'Stays inside the chat', google: 'A long string of characters' }
  ];

  function renderCompare(container) {
    var table = document.createElement('table');
    table.className = 'compare-table';
    function cell(tag, key, cls) {
      var el = document.createElement(tag);
      if (cls) el.className = cls;
      if (key) { el.setAttribute('data-i18n', key); el.textContent = key; }
      return el;
    }
    var head = document.createElement('tr');
    head.appendChild(cell('th', ''));
    head.appendChild(cell('th', 'Pokkit', 'compare-us'));
    head.appendChild(cell('th', 'LINE'));
    head.appendChild(cell('th', 'Google Drive'));
    var thead = document.createElement('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    COMPARE_ROWS.forEach(function (row) {
      var tr = document.createElement('tr');
      var label = cell('th', row.label);
      label.setAttribute('scope', 'row');
      tr.appendChild(label);
      tr.appendChild(cell('td', row.pokkit, 'compare-us'));
      tr.appendChild(cell('td', row.line));
      tr.appendChild(cell('td', row.google));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    container.innerHTML = '';
    container.appendChild(table);
    if (window.applyI18n) window.applyI18n(container);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.compare'), renderCompare);

  function loadPricing() {
    apiRequest('GET', '/api/tiers', null, function (tiers) {
      if (!tiers) return;
      fillPlanNumbers(tiers);
      // 金流已接上 → 顯示結帳按鈕,收起「通知我」登記框
      var checkoutBtn = document.getElementById('proCheckoutBtn');
      var interestBox = document.getElementById('proInterestBox');
      if (tiers.pro && tiers.pro.available) {
        if (checkoutBtn) checkoutBtn.hidden = false;
        if (interestBox) interestBox.hidden = true;
      }
    });
    var input = document.getElementById('proInterestEmail');
    if (input && !input.value && currentUser && currentUser.email) input.value = currentUser.email;
  }
  (function bindPricing() {
    var freeBtn = document.getElementById('priceFreeBtn');
    if (freeBtn) freeBtn.addEventListener('click', function () {
      if (currentUser) { navigate('account', true); return; }
      startLogin();
    });
    var heroBtn = document.getElementById('heroStartBtn');
    if (heroBtn) heroBtn.addEventListener('click', function () {
      if (currentUser) { navigate('account', true); return; }
      startLogin();
    });
    var promoBtn = document.getElementById('acctPromoBtn');
    if (promoBtn) promoBtn.addEventListener('click', function () { navigate('pricing', true); });
    var checkoutBtn = document.getElementById('proCheckoutBtn');
    if (checkoutBtn) checkoutBtn.addEventListener('click', function () {
      if (!currentUser) {
        startLogin();
        return;
      }
      checkoutBtn.disabled = true;
      // 已是 Pro 就別讓他重複刷 — 改走退訂確認
      apiRequest('GET', '/api/user/storage', null, function (st) {
        if (st && st.isPremium) {
          checkoutBtn.disabled = false;
          var msg = window.t ? window.t('You are already Pro. Cancel your subscription?') : 'You are already Pro. Cancel your subscription?';
          confirmDialog(msg, { okLabel: window.t ? window.t('OK') : 'OK' }).then(function (ok) {
            if (!ok) return;
            apiRequest('POST', '/api/billing/cancel', {}, function (d) {
              if (d && d.ok) toast(window.t ? window.t('Subscription cancelled — Pro stays until the end of the paid period.') : 'Subscription cancelled — Pro stays until the end of the paid period.');
            });
          });
          return;
        }
        toast(window.t ? window.t('Redirecting to secure checkout…') : 'Redirecting to secure checkout…');
        apiRequest('POST', '/api/billing/checkout', {}, function (d) {
          checkoutBtn.disabled = false;
          if (d && d.checkout_url) location.href = d.checkout_url;
        });
      });
    });
    var interestBtn = document.getElementById('proInterestBtn');
    if (interestBtn) interestBtn.addEventListener('click', function () {
      var input = document.getElementById('proInterestEmail');
      var email = input ? input.value.trim() : '';
      if (!email) { toast(window.t ? window.t('Enter your email first') : 'Enter your email first', true); return; }
      interestBtn.disabled = true;
      apiRequest('POST', '/api/pro-interest', { email: email }, function (data) {
        interestBtn.disabled = false;
        if (data && data.ok) {
          toast(window.t ? window.t('You are in! We will email you when Pro launches.') : 'You are in! We will email you when Pro launches.');
          interestBtn.textContent = window.t ? window.t('Registered ✓') : 'Registered ✓';
          interestBtn.disabled = true;
        }
      });
    });
  })();

  // ── SSE: processing events push (polling drops to 15s safety net) ──
  var sse = null;
  var sseRetryTimer = null;
  function connectEvents() {
    if (sse || typeof EventSource === 'undefined') return;
    var token = getToken();
    if (!token) return;
    try {
      sse = new EventSource('/api/events?token=' + encodeURIComponent(token));
      sse.onmessage = function (e) {
        var ev; try { ev = JSON.parse(e.data); } catch (_) { return; }
        // 事件只當「叫醒」訊號 — 真相仍問 status API (帶 duration/media_type)
        if (ev && ev.id && processingIds[ev.id]) pollProcessingBatch();
      };
      sse.onerror = function () {
        try { sse.close(); } catch (_) { /* already dead */ }
        sse = null;
        if (!sseRetryTimer) sseRetryTimer = setTimeout(function () {
          sseRetryTimer = null;
          if (currentUser) connectEvents();
        }, 30000);
      };
    } catch (_) { sse = null; }
  }
  function disconnectEvents() {
    if (sseRetryTimer) { clearTimeout(sseRetryTimer); sseRetryTimer = null; }
    if (sse) { try { sse.close(); } catch (_) { /* */ } sse = null; }
  }

  function pollPhotoStatus(id) {
    processingIds[id] = true;
    if (!processingTimer) {
      // SSE 在線時輪詢只是 15s 保底; 沒 SSE 才回到 2s 輪詢
      processingTimer = setInterval(pollProcessingBatch, sse ? 15000 : 2000);
    }
  }

  function pollProcessingBatch() {
    var ids = Object.keys(processingIds);
    if (ids.length === 0) {
      clearInterval(processingTimer);
      processingTimer = null;
      return;
    }
    var batch = ids.slice(0, 200); // remaining ids are picked up on the next tick
    apiRequest('GET', '/api/photos/status?ids=' + encodeURIComponent(batch.join(',')), null, function (data) {
      if (!data || !data.statuses) return;
      for (var i = 0; i < batch.length; i++) {
        var pid = batch[i];
        var info = data.statuses[pid]; // { status, duration, media_type } or undefined
        if (!info) {
          // Unknown id (deleted, or never existed) — stop polling it.
          delete processingIds[pid];
        } else if (info.status === 'ready') {
          delete processingIds[pid];
          markPhotoReady(pid, info);
        } else if (info.status === 'failed') {
          delete processingIds[pid];
          toast('Processing failed: ' + pid, true);
        } else if (info.status === 'duplicate') {
          // 入庫自動去重:這張跟既有照片/影片內容相同,伺服器已自動略過
          delete processingIds[pid];
          var dupCell = $photoGrid.querySelector('[data-id="' + pid + '"]');
          if (dupCell) dupCell.remove();
          for (var gi = galleryPhotos.length - 1; gi >= 0; gi--) {
            if (galleryPhotos[gi].id === pid) galleryPhotos.splice(gi, 1);
          }
          toast('1 張重複內容已自動略過(已有相同的一份)');
        }
      }
    });
  }

  // info (optional) carries fresh { duration, media_type } from the status poll,
  // so a just-finished video shows its duration without needing a reload.
  function markPhotoReady(id, info) {
    var entry = null;
    for (var i = 0; i < galleryPhotos.length; i++) {
      if (galleryPhotos[i].id === id) {
        galleryPhotos[i].status = 'ready';
        if (info && info.duration != null) galleryPhotos[i].duration = info.duration;
        entry = galleryPhotos[i];
        break;
      }
    }

    var cell = $photoGrid.querySelector('[data-id="' + id + '"]');
    if (!cell) cell = $allPhotoGrid.querySelector('[data-id="' + id + '"]');
    if (!cell) return;

    // Prefer fresh server info; fall back to the (possibly stale) gallery entry.
    var isVideo = info ? info.media_type === 'video' : (entry && isVideoEntry(entry));
    var duration = info && info.duration != null ? info.duration : (entry && entry.duration);

    cell.innerHTML = '';
    var checkbox = document.createElement('div');
    checkbox.className = 'photo-checkbox';
    cell.appendChild(checkbox);
    var img = document.createElement('img');
    img.src = '/photos/' + id + '/thumb.webp';
    img.loading = 'lazy';
    cell.appendChild(img);
    if (isVideo) {
      var playIcon = document.createElement('div');
      playIcon.className = 'video-play-icon';
      cell.appendChild(playIcon);
      if (duration) {
        var dur = document.createElement('div');
        dur.className = 'video-duration';
        dur.textContent = formatDuration(duration);
        cell.appendChild(dur);
      }
    }
  }

  // ── Found: files dropped in that are already here ─────
  // 相片庫的照片/影片才開檢視器;分享連結(有密碼或期限)沒有檢視器可開。
  function isViewableFound(entry) {
    return !!entry && (entry.media_type === 'photo' || entry.media_type === 'video')
      && entry.status === 'ready' && !entry.locked && !entry.expires_at;
  }

  // 檢視器自己一串,不動相簿/格子的 galleryPhotos(那串還在載入、計數、給格子點)。
  // 已經載進畫面的照片就用同一個物件,在這裡改筆記,回到格子也是改過的。
  var foundPhotos = null;
  function lbList() { return foundPhotos || galleryPhotos; }
  function showFoundPhotos(entries) {
    toast(entries.length === 1 ? 'Already here' : 'These are already here');
    openLightbox(0, entries.map(function (e) {
      return findLoadedPhoto(e.id) || Object.assign({}, e);
    }));
    // 排回最上面:這台的格子重載,別台電腦開頁也是第一排
    var ids = entries.map(function (e) { return e.id; });
    apiRequest('POST', '/api/photos/to-top', { photo_ids: ids }, function (r) {
      if (r && r.moved > 0) reloadCurrentGrid();
    });
  }
  function findLoadedPhoto(id) {
    var lists = [galleryPhotos, allPhotos, videosData];
    for (var l = 0; l < lists.length; l++) {
      for (var i = 0; i < lists[l].length; i++) if (lists[l][i].id === id) return lists[l][i];
    }
    return null;
  }

  // ── Lightbox ──────────────────────────────────────────
  // list:只有「已經有了」那條路會給,其他一律看 galleryPhotos
  function openLightbox(index, list) {
    foundPhotos = list || null;
    lightboxIndex = index;
    showLightboxPhoto();
    $lightbox.classList.add('active');
  }

  function closeLightbox() {
    $lightbox.classList.remove('active');
    $lightbox.classList.remove('notes-open');
    lightboxIndex = -1;
    foundPhotos = null;
    // Pause and reset video when closing
    $lightboxVideo.pause();
    $lightboxVideo.removeAttribute('src');
    $lightboxVideo.hidden = true;
    $lightboxImg.hidden = false;
  }

  function showLightboxPhoto() {
    if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
    var photo = lbList()[lightboxIndex];

    // Header: filename + counter
    $lightboxFilename.textContent = photo.filename;
    $lightboxCounter.textContent = (lightboxIndex + 1) + ' / ' + lbList().length;

    // Bottom info line
    var infoParts = [];
    if (photo.width && photo.height) infoParts.push(photo.width + '\u00d7' + photo.height);
    if (photo.duration) infoParts.push(formatDuration(photo.duration));
    if (photo.taken_at) infoParts.push(formatDate(photo.taken_at));
    $lightboxInfo.textContent = infoParts.join(' \u00b7 ');

    // Download (force-download original) + host-only Locate
    if ($lightboxDownload) {
      $lightboxDownload.href = '#';
      $lightboxDownload.onclick = function (e) {
        e.preventDefault();
        triggerDownload(photo.id, photo.filename || '');
      };
    }
    if ($lightboxLocate) {
      $lightboxLocate.hidden = !isLocalhost();
    }
    if ($lightboxSendPlottr) {
      $lightboxSendPlottr.hidden = !isVideoEntry(photo);
    }

    // Notes — collapsed by default (toggled via the Note button) so they never
    // cover the video controls. Just prime the content + flag whether any exist.
    $lightbox.classList.remove('notes-open');
    $lightboxNotesEdit.hidden = true;
    $lightboxNotesDisplay.hidden = false;
    if (photo.notes) {
      $lightboxNotesDisplay.textContent = photo.notes;
      $lightboxNotesDisplay.classList.remove('placeholder');
    } else {
      $lightboxNotesDisplay.textContent = 'Add notes...';
      $lightboxNotesDisplay.classList.add('placeholder');
    }
    if ($lightboxNoteToggle) $lightboxNoteToggle.classList.toggle('has-notes', !!photo.notes);

    // Reset skeleton: media fades in once loaded, so the fixed window never pops.
    var $media = $lightboxImg.parentNode;
    if ($media) $media.classList.remove('loaded');
    var markLoaded = function () { if ($media) $media.classList.add('loaded'); };

    if (isVideoEntry(photo)) {
      // Clean up previous video before loading new one
      $lightboxVideo.pause();
      $lightboxVideo.removeAttribute('src');
      $lightboxImg.hidden = true;
      $lightboxVideo.hidden = false;
      // Show the thumbnail instantly as a poster instead of a black frame while buffering
      $lightboxVideo.poster = '/photos/' + photo.id + '/thumb.webp';
      $lightboxVideo.onloadedmetadata = markLoaded;
      $lightboxVideo.src = '/photos/' + photo.id + '/video.mp4';
      $lightboxVideo.load();
    } else {
      $lightboxVideo.pause();
      $lightboxVideo.removeAttribute('src');
      $lightboxVideo.hidden = true;
      $lightboxImg.hidden = false;
      $lightboxImg.onload = markLoaded;
      $lightboxImg.src = '/photos/' + photo.id + '/photo.webp';
      if ($lightboxImg.complete) markLoaded();
    }
  }

  $lightboxClose.addEventListener('click', closeLightbox);
  $lightboxPrev.addEventListener('click', function () {
    if (lightboxIndex > 0) { lightboxIndex--; showLightboxPhoto(); }
  });
  $lightboxNext.addEventListener('click', function () {
    if (lightboxIndex < lbList().length - 1) { lightboxIndex++; showLightboxPhoto(); }
  });

  if ($lightboxLocate) {
    $lightboxLocate.addEventListener('click', function () {
      if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
      revealFile(lbList()[lightboxIndex].id, $lightboxLocate);
    });
  }

  $lightboxDelete.addEventListener('click', function () {
    if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
    var photo = lbList()[lightboxIndex];
    confirmDialog(window.t ? window.t('Delete this photo?') : 'Delete this photo?').then(function (ok) {
    if (!ok) return;
    apiRequest('DELETE', '/files/' + photo.id, null, function (r) {
      toast(r && r.trashed ? (window.t ? window.t('Moved to trash') : 'Moved to trash') : 'Deleted');
      removePhotoEverywhere(photo.id);
      $galleryCount.textContent = galleryPhotos.length + ' photos';
      if (lbList().length === 0) {
        closeLightbox();
      } else if (lightboxIndex >= lbList().length) {
        lightboxIndex = lbList().length - 1;
        showLightboxPhoto();
      } else {
        showLightboxPhoto();
      }
      scheduleStatsRefresh();
    });
    });
  });

  $lightboxCover.addEventListener('click', function () {
    if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
    var photo = lbList()[lightboxIndex];
    setAlbumCover(photo.id);
  });

  $lightbox.addEventListener('click', function (e) {
    if (e.target === $lightbox) closeLightbox();
  });

  document.addEventListener('keydown', function (e) {
    if (!$lightbox.classList.contains('active')) return;
    if (e.key === 'Escape') {
      if (!$lightboxNotesEdit.hidden) {
        cancelNotesEdit();
        return;
      }
      closeLightbox();
    }
    // Don't navigate when editing notes
    if (!$lightboxNotesEdit.hidden) return;
    if (e.key === 'ArrowLeft' && lightboxIndex > 0) { lightboxIndex--; showLightboxPhoto(); }
    if (e.key === 'ArrowRight' && lightboxIndex < lbList().length - 1) { lightboxIndex++; showLightboxPhoto(); }
  });

  // ── Notes Click-to-Edit ───────────────────────────────
  var notesOriginalValue = '';

  $lightboxNotesDisplay.addEventListener('click', function (e) {
    e.stopPropagation();
    if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
    var photo = lbList()[lightboxIndex];
    notesOriginalValue = photo.notes || '';
    $lightboxNotesEdit.value = notesOriginalValue;
    $lightboxNotesDisplay.hidden = true;
    $lightboxNotesEdit.hidden = false;
    $lightboxNotesEdit.focus();
  });

  // "Note" button toggles the collapsed notes panel; opening an empty note
  // jumps straight to editing.
  if ($lightboxNoteToggle) {
    $lightboxNoteToggle.addEventListener('click', function (e) {
      e.stopPropagation();
      var opening = !$lightbox.classList.contains('notes-open');
      $lightbox.classList.toggle('notes-open', opening);
      if (opening) {
        var photo = lbList()[lightboxIndex];
        if (photo && !photo.notes) {
          notesOriginalValue = '';
          $lightboxNotesEdit.value = '';
          $lightboxNotesDisplay.hidden = true;
          $lightboxNotesEdit.hidden = false;
          $lightboxNotesEdit.focus();
        }
      } else {
        cancelNotesEdit();
      }
    });
  }

  $lightboxNotesEdit.addEventListener('keydown', function (e) {
    e.stopPropagation();
    if (e.key === 'Escape') {
      cancelNotesEdit();
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveNotes();
    }
  });

  $lightboxNotesEdit.addEventListener('blur', function () {
    saveNotes();
  });

  $lightboxNotesEdit.addEventListener('click', function (e) {
    e.stopPropagation();
  });

  function cancelNotesEdit() {
    $lightboxNotesEdit.hidden = true;
    $lightboxNotesDisplay.hidden = false;
  }

  function saveNotes() {
    if ($lightboxNotesEdit.hidden) return;
    if (lightboxIndex < 0 || lightboxIndex >= lbList().length) return;
    var photo = lbList()[lightboxIndex];
    var newValue = $lightboxNotesEdit.value.trim();
    var oldValue = (photo.notes || '').trim();

    $lightboxNotesEdit.hidden = true;
    $lightboxNotesDisplay.hidden = false;

    if (newValue === oldValue) return;

    photo.notes = newValue || null;
    if (photo.notes) {
      $lightboxNotesDisplay.textContent = photo.notes;
      $lightboxNotesDisplay.classList.remove('placeholder');
    } else {
      $lightboxNotesDisplay.textContent = 'Add notes...';
      $lightboxNotesDisplay.classList.add('placeholder');
    }

    apiRequest('PUT', '/api/photos/' + photo.id, { notes: newValue || '' }, function () {
      toast('Notes saved');
    });
  }

  // ── Multi-Select Mode ─────────────────────────────────

  function enterSelectMode() {
    selectMode = true;
    selectedIds = [];
    updateSelectionUI();
    var grid = currentTab === 'photos' ? $allPhotoGrid : $photoGrid;
    grid.classList.add('select-mode');
    $selectionBar.classList.add('active');
    if ($gallerySelect) $gallerySelect.textContent = 'Cancel';
    if ($allPhotosSelect) $allPhotosSelect.textContent = 'Cancel';
  }

  function exitSelectMode() {
    selectMode = false;
    selectedIds = [];
    $selectionBar.classList.remove('active');
    $photoGrid.classList.remove('select-mode');
    $allPhotoGrid.classList.remove('select-mode');
    if ($gallerySelect) $gallerySelect.textContent = 'Select';
    if ($allPhotosSelect) $allPhotosSelect.textContent = 'Select';
    // Remove selected class from all cells
    var cells = document.querySelectorAll('.photo-cell.selected');
    for (var i = 0; i < cells.length; i++) cells[i].classList.remove('selected');
  }

  function togglePhotoSelection(id, cell) {
    var idx = selectedIds.indexOf(id);
    if (idx === -1) {
      selectedIds.push(id);
      cell.classList.add('selected');
    } else {
      selectedIds.splice(idx, 1);
      cell.classList.remove('selected');
    }
    updateSelectionUI();
  }

  function updateSelectionUI() {
    $selectionCount.textContent = selectedIds.length + ' selected';
    if ($selectionSendPlottr) {
      $selectionSendPlottr.hidden = !selectedIds.some(function (id) { var p = findPhotoById(id); return p && isVideoEntry(p); });
    }
  }

  $gallerySelect.addEventListener('click', function () {
    if (selectMode) { exitSelectMode(); } else { enterSelectMode(); }
  });

  $allPhotosSelect.addEventListener('click', function () {
    if (selectMode) { exitSelectMode(); } else { enterSelectMode(); }
  });

  $selectionCancel.addEventListener('click', exitSelectMode);

  if ($selectionDownload) {
    $selectionDownload.addEventListener('click', function () {
      if (!selectedIds.length) return;
      toast('Downloading ' + selectedIds.length + ' file' + (selectedIds.length === 1 ? '' : 's') + '…');
      // Server sets the real filename via Content-Disposition, so id alone is enough
      selectedIds.slice().forEach(function (id, i) {
        setTimeout(function () { triggerDownload(id, ''); }, i * 600);
      });
    });
  }

  // Long press to enter select mode
  var longPressTimer = null;
  function setupLongPress(grid) {
    grid.addEventListener('pointerdown', function (e) {
      var cell = e.target.closest('.photo-cell');
      if (!cell || selectMode) return;
      longPressTimer = setTimeout(function () {
        enterSelectMode();
        togglePhotoSelection(cell.dataset.id, cell);
      }, 600);
    });
    grid.addEventListener('pointerup', function () { clearTimeout(longPressTimer); });
    grid.addEventListener('pointerleave', function () { clearTimeout(longPressTimer); });
    grid.addEventListener('pointermove', function () { clearTimeout(longPressTimer); });
  }
  setupLongPress($photoGrid);
  setupLongPress($allPhotoGrid);

  // ── Album Picker ─────────────────────────────────────

  $selectionMove.addEventListener('click', openAlbumPicker);
  $albumPickerOverlay.addEventListener('click', closeAlbumPicker);
  $albumPickerNew.addEventListener('click', function () {
    promptDialog(window.t ? window.t('Album name') : 'Album name', { okLabel: window.t ? window.t('Create') : 'Create' }).then(function (name) {
      if (!name || !name.trim()) return;
      apiRequest('POST', '/api/albums', { name: name.trim() }, function (album) {
        bulkMovePhotos(album.id);
      });
    });
  });

  function openAlbumPicker() {
    if (selectedIds.length === 0) return;
    apiRequest('GET', '/api/albums', null, function (albums) {
      $albumPickerList.innerHTML = '';
      for (var i = 0; i < albums.length; i++) {
        (function (album) {
          var item = document.createElement('div');
          item.className = 'album-picker-item';
          var albumName = document.createElement('span');
          albumName.textContent = album.name;
          var albumCount = document.createElement('span');
          albumCount.className = 'album-picker-item-count';
          albumCount.textContent = String(album.photo_count || 0);
          item.appendChild(albumName);
          item.appendChild(albumCount);
          item.addEventListener('click', function () {
            bulkMovePhotos(album.id);
          });
          $albumPickerList.appendChild(item);
        })(albums[i]);
      }
      $albumPicker.classList.add('active');
    });
  }

  function closeAlbumPicker() {
    $albumPicker.classList.remove('active');
  }

  function bulkMovePhotos(albumId) {
    closeAlbumPicker();
    apiRequest('PUT', '/api/photos/bulk-move', { photo_ids: selectedIds, album_id: albumId }, function (data) {
      toast('Moved ' + (data.moved || selectedIds.length) + ' photos');
      exitSelectMode();
      // Refresh current view
      if (currentTab === 'photos') {
        loadAllPhotos();
      } else if (currentAlbumId) {
        openAlbum(currentAlbumId, currentAlbumName);
      }
    });
  }

  // 多選批次刪除(進垃圾桶,可還原)
  var $selectionDelete = document.getElementById('selectionDelete');
  if ($selectionDelete) {
    $selectionDelete.addEventListener('click', function () {
      if (!selectedIds.length) return;
      var ids = selectedIds.slice();
      confirmDialog('把 ' + ids.length + ' 個項目移到垃圾桶？\n(可在垃圾桶還原)', { okLabel: window.t ? window.t('OK') : 'OK' }).then(function (ok) {
      if (!ok) return;
      apiRequest('POST', '/api/photos/bulk-trash', { photo_ids: ids }, function (data) {
        toast('已移到垃圾桶:' + (data && data.trashed != null ? data.trashed : ids.length) + ' 個');
        exitSelectMode();
        // surgical: 三個分頁 (含之前漏掉的 Videos) 即刪即消失, 不用整頁重載
        ids.forEach(removePhotoEverywhere);
        if (currentAlbumId) $galleryCount.textContent = galleryPhotos.length + ' photos';
        scheduleStatsRefresh();
      });
      });
    });
  }

  // ── All Photos Tab ───────────────────────────────────

  function loadAllPhotos() {
    // Reset scroll state
    allPhotosOffset = 0;
    allPhotosHasMore = true;
    allPhotosLoading = false;
    allPhotos = [];
    if (allPhotosScrollLoader) { allPhotosScrollLoader.destroy(); allPhotosScrollLoader = null; }

    $allPhotoGrid.innerHTML = '';
    allPhotosLastMonth = null;
    fillGridSkeletons($allPhotoGrid);
    // Load album map first, then start paginated photo loading
    apiRequest('GET', '/api/albums', null, function (albums) {
      allPhotosAlbumMap = {};
      for (var i = 0; i < albums.length; i++) {
        allPhotosAlbumMap[albums[i].id] = albums[i].name;
      }
      loadAllPhotosPage();
    });
  }

  function loadAllPhotosPage() {
    if (allPhotosLoading || !allPhotosHasMore) return;
    allPhotosLoading = true;

    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/photos?type=photo&limit=' + ALL_PHOTOS_PAGE_SIZE + '&offset=' + allPhotosOffset + gridSortQuery());
    setAuthHeader(xhr);
    xhr.addEventListener('load', function () {
      allPhotosLoading = false;
      if (allPhotosOffset === 0) clearGridSkeletons($allPhotoGrid);
      if (xhr.status < 200 || xhr.status >= 300) return;
      var photos;
      try { photos = JSON.parse(xhr.responseText); } catch (_) { return; }
      if (!photos) return;

      if (allPhotosOffset === 0 && photos.length === 0) {
        $allPhotoGrid.innerHTML = '<div class="empty-state"><div class="empty-state-icon">~</div><div class="empty-state-text">No photos yet</div></div>';
        return;
      }

      // Deduplicate by ID
      var seen = {};
      for (var j = 0; j < allPhotos.length; j++) {
        seen[allPhotos[j].id] = true;
      }
      var newPhotos = photos.filter(function (p) {
        if (seen[p.id]) return false;
        seen[p.id] = true;
        return true;
      });

      for (var i = 0; i < newPhotos.length; i++) {
        // 時間軸: 分組鍵必須 = 排序鍵 — 拍攝模式標拍攝月, 上傳模式標上傳月,
        // 不然月份標題會乒乓 (60 張切 16 次的實案)
        var ts = gridSortBy() === 'uploaded'
          ? newPhotos[i].uploaded_at
          : (newPhotos[i].taken_at || newPhotos[i].uploaded_at);
        var month = monthLabel(ts);
        if (month !== allPhotosLastMonth) {
          allPhotosLastMonth = month;
          var hdr = document.createElement('div');
          hdr.className = 'photo-month-header';
          hdr.textContent = month;
          $allPhotoGrid.appendChild(hdr);
        }
        allPhotos.push(newPhotos[i]);
        addAllPhotoCell(newPhotos[i], allPhotos.length - 1);
      }

      allPhotosOffset += photos.length;
      if (photos.length < ALL_PHOTOS_PAGE_SIZE) {
        allPhotosHasMore = false;
        if (allPhotosScrollLoader) { allPhotosScrollLoader.destroy(); allPhotosScrollLoader = null; }
      } else if (!allPhotosScrollLoader) {
        allPhotosScrollLoader = createScrollLoader($allPhotoGrid, loadAllPhotosPage);
      } else {
        allPhotosScrollLoader.bump();
      }
    });
    xhr.addEventListener('error', function () {
      allPhotosLoading = false;
      if (allPhotosOffset === 0) clearGridSkeletons($allPhotoGrid);
    });
    xhr.send();
  }

  var allPhotosLastMonth = null;
  function monthLabel(ts) {
    if (!ts) return '';
    var d = new Date(ts);
    return d.getFullYear() + (window.t && window.t('year-sep') !== 'year-sep' ? window.t('year-sep') : '/') + (d.getMonth() + 1 < 10 ? '0' : '') + (d.getMonth() + 1);
  }

  function addAllPhotoCell(photo, index) {
    var cell = document.createElement('div');
    cell.className = 'photo-cell';
    cell.dataset.id = photo.id;

    var checkbox = document.createElement('div');
    checkbox.className = 'photo-checkbox';
    cell.appendChild(checkbox);

    if (photo.status === 'ready') {
      var img = document.createElement('img');
      img.src = '/photos/' + photo.id + '/thumb.webp';
      img.loading = 'lazy';
      cell.appendChild(img);

      // Video overlay: play icon + duration badge
      if (isVideoEntry(photo)) {
        var playIcon = document.createElement('div');
        playIcon.className = 'video-play-icon';
        cell.appendChild(playIcon);
        if (photo.duration) {
          var dur = document.createElement('div');
          dur.className = 'video-duration';
          dur.textContent = formatDuration(photo.duration);
          cell.appendChild(dur);
        }
      }

      // Album badge
      if (photo.album_id && allPhotosAlbumMap[photo.album_id]) {
        var badge = document.createElement('div');
        badge.className = 'album-badge';
        badge.textContent = allPhotosAlbumMap[photo.album_id];
        cell.appendChild(badge);
      }
    } else {
      var overlay = document.createElement('div');
      overlay.className = 'processing-overlay';
      var spinner = document.createElement('div');
      spinner.className = 'processing-spinner';
      overlay.appendChild(spinner);
      cell.appendChild(overlay);
    }

    cell.addEventListener('click', function () {
      if (selectMode) {
        togglePhotoSelection(photo.id, cell);
        return;
      }
      if (photo.status === 'ready') {
        // index 點擊當下才算 — 陣列刪過東西後, 建立時捕捉的 index 會偏移
        galleryPhotos = allPhotos;
        var liveIndex = allPhotos.indexOf(photo);
        if (liveIndex === -1) return; // 已被刪掉的殘影, 不開
        foundPhotos = null;
        lightboxIndex = liveIndex;
        showLightboxPhoto();
        $lightbox.classList.add('active');
      }
    });

    $allPhotoGrid.appendChild(cell);
  }

  // ── Videos Tab ─────────────────────────────────────────

  function loadVideos() {
    videosOffset = 0;
    videosHasMore = true;
    videosLoading = false;
    videosData = [];
    if (videosScrollLoader) { videosScrollLoader.destroy(); videosScrollLoader = null; }

    $videoGrid.innerHTML = '';
    fillGridSkeletons($videoGrid);
    loadVideosPage();
  }

  function loadVideosPage() {
    if (videosLoading || !videosHasMore) return;
    videosLoading = true;

    var xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/photos?type=video&limit=' + VIDEOS_PAGE_SIZE + '&offset=' + videosOffset + gridSortQuery());
    setAuthHeader(xhr);
    xhr.addEventListener('load', function () {
      videosLoading = false;
      if (videosOffset === 0) clearGridSkeletons($videoGrid);
      if (xhr.status < 200 || xhr.status >= 300) return;
      var videos;
      try { videos = JSON.parse(xhr.responseText); } catch (_) { return; }
      if (!videos) return;

      if (videosOffset === 0 && videos.length === 0) {
        $videoGrid.innerHTML = '<div class="empty-state"><div class="empty-state-icon">~</div><div class="empty-state-text">No videos yet</div></div>';
        return;
      }

      var seen = {};
      for (var j = 0; j < videosData.length; j++) {
        seen[videosData[j].id] = true;
      }
      var newVideos = videos.filter(function (v) {
        if (seen[v.id]) return false;
        seen[v.id] = true;
        return true;
      });

      for (var i = 0; i < newVideos.length; i++) {
        videosData.push(newVideos[i]);
        addVideoCell(newVideos[i], videosData.length - 1);
      }

      videosOffset += videos.length;
      if (videos.length < VIDEOS_PAGE_SIZE) {
        videosHasMore = false;
        if (videosScrollLoader) { videosScrollLoader.destroy(); videosScrollLoader = null; }
      } else if (!videosScrollLoader) {
        videosScrollLoader = createScrollLoader($videoGrid, loadVideosPage);
      } else {
        videosScrollLoader.bump();
      }
    });
    xhr.addEventListener('error', function () {
      videosLoading = false;
      if (videosOffset === 0) clearGridSkeletons($videoGrid);
    });
    xhr.send();
  }

  function addVideoCell(video, index) {
    var cell = document.createElement('div');
    cell.className = 'photo-cell';
    cell.dataset.id = video.id;

    var checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'cell-checkbox';
    checkbox.checked = !!selectedFiles[video.id];
    if (checkbox.checked) cell.classList.add('selected');
    checkbox.addEventListener('click', function (e) { e.stopPropagation(); });
    checkbox.addEventListener('change', function () {
      if (checkbox.checked) { selectedFiles[video.id] = video.filename; cell.classList.add('selected'); }
      else { delete selectedFiles[video.id]; cell.classList.remove('selected'); }
      updateSelectionBar();
    });
    cell.appendChild(checkbox);

    if (video.status === 'ready') {
      var img = document.createElement('img');
      img.src = '/photos/' + video.id + '/thumb.webp';
      img.loading = 'lazy';
      cell.appendChild(img);

      var playIcon = document.createElement('div');
      playIcon.className = 'video-play-icon';
      cell.appendChild(playIcon);

      if (video.duration) {
        var dur = document.createElement('div');
        dur.className = 'video-duration';
        dur.textContent = formatDuration(video.duration);
        cell.appendChild(dur);
      }
    } else {
      var overlay = document.createElement('div');
      overlay.className = 'processing-overlay';
      var spinner = document.createElement('div');
      spinner.className = 'processing-spinner';
      overlay.appendChild(spinner);
      cell.appendChild(overlay);
    }

    cell.addEventListener('click', function () {
      if (videoLongPressed) { videoLongPressed = false; return; }
      if (videoSelectMode) {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event('change'));
        return;
      }
      if (video.status === 'ready') {
        galleryPhotos = videosData;
        var liveIndex = videosData.indexOf(video);
        if (liveIndex === -1) return;
        foundPhotos = null;
        lightboxIndex = liveIndex;
        showLightboxPhoto();
        $lightbox.classList.add('active');
      }
    });

    $videoGrid.appendChild(cell);
  }

  // ── API Helper ────────────────────────────────────────
  var lastAuthToast = 0;
  // Every 401 funnels through here. While the SDK is still swapping the refresh
  // token for a fresh access token, a 401 is a race, not a verdict — swallow it
  // and let onAuthChange/reconcileAuth settle the real state. Logged in stays
  // logged in; only a post-init 401 means the session is actually dead.
  function authExpired() {
    if (sdkBusy()) return;
    // 從來沒登入過的人打到需要 auth 的端點收 401 是正常的,不是「過期」——
    // 別拿過期字眼嚇唬根本沒登入的訪客(只有曾登入才算 session 失效)。
    var wasLoggedIn = currentUser || loadCachedUser();
    applyLoggedOut();
    if (wasLoggedIn && Date.now() - lastAuthToast > 5000) {
      lastAuthToast = Date.now();
      toast('Session expired, please log in again', true);
    }
  }
  function apiRequest(method, url, body, callback) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url);
    setAuthHeader(xhr);
    if (body) xhr.setRequestHeader('Content-Type', 'application/json');

    xhr.addEventListener('load', function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          var data = JSON.parse(xhr.responseText);
          if (callback) callback(data);
        } catch (_) {
          if (callback) callback(null);
        }
      } else if (xhr.status === 401) {
        authExpired();
      } else if (xhr.status === 429) {
        toast('Too many requests, please wait a moment', true);
      } else {
        var err = 'Request failed';
        try { err = JSON.parse(xhr.responseText).error || err; } catch (_) { /* */ }
        toast(err, true);
      }
    });

    xhr.addEventListener('error', function () { toast('Network error', true); });
    xhr.send(body ? JSON.stringify(body) : null);
  }

  // ── Swipe Cleanup Mode ────────────────────────────────
  var swipePhotos = [];
  var swipeIndex = 0;
  var swipeDeletedCount = 0;
  var swipeDragging = false;
  var swipeDragStartX = 0;
  var swipeDragX = 0;
  var swipeBusy = false;

  // Track reviewed photos per album in localStorage
  function getReviewedIds(albumId) {
    try {
      return JSON.parse(localStorage.getItem('pokkit_reviewed_' + albumId) || '[]');
    } catch (_) { return []; }
  }

  function markReviewed(albumId, photoId) {
    var ids = getReviewedIds(albumId);
    if (ids.indexOf(photoId) === -1) ids.push(photoId);
    localStorage.setItem('pokkit_reviewed_' + albumId, JSON.stringify(ids));
  }

  function resetReviewed(albumId) {
    localStorage.removeItem('pokkit_reviewed_' + albumId);
  }

  function enterSwipeMode() {
    var readyPhotos = galleryPhotos.filter(function (p) { return p.status === 'ready'; });
    // Deduplicate by ID (safety net)
    var seen = {};
    readyPhotos = readyPhotos.filter(function (p) {
      if (seen[p.id]) return false;
      seen[p.id] = true;
      return true;
    });
    var reviewed = getReviewedIds(currentAlbumId);
    swipePhotos = readyPhotos.filter(function (p) { return reviewed.indexOf(p.id) === -1; });

    if (swipePhotos.length === 0 && readyPhotos.length > 0) {
      confirmDialog('All ' + readyPhotos.length + ' photos already reviewed.\nReset and review all again?', { okLabel: window.t ? window.t('Reset') : 'Reset', danger: false }).then(function (ok) {
        if (!ok) return;
        resetReviewed(currentAlbumId);
        enterSwipeMode(); // reviewed 已清空, 重入直接開始
      });
      return;
    }
    if (swipePhotos.length === 0) { toast('No photos to review'); return; }

    swipeIndex = 0;
    swipeDeletedCount = 0;
    swipeFiledCount = 0;
    swipeBusy = false;
    $swipeSummary.classList.remove('visible');
    $swipeStage.style.display = '';
    $swipeHint.style.display = '';
    $swipeActions.style.display = '';
    $swipeMode.classList.add('active');
    document.body.style.overflow = 'hidden';
    loadSwipeAlbums();
    showSwipeCard();
  }

  // ── 滑動快分:底部相簿快捷鍵(左滑刪、右滑留、點相簿=直接歸檔並前進) ──
  var swipeFiledCount = 0;
  var $swipeAlbums = document.getElementById('swipeAlbums');

  function loadSwipeAlbums() {
    if (!$swipeAlbums) return;
    $swipeAlbums.innerHTML = '';
    apiRequest('GET', '/api/albums', null, function (albums) {
      if (!albums || !albums.length) return;
      // 目前相簿視圖內刷卡時,排除「自己」(移回自己沒意義)
      var shown = albums.filter(function (a) { return a.id !== currentAlbumId; }).slice(0, 4);
      for (var i = 0; i < shown.length; i++) {
        (function (album, idx) {
          var b = document.createElement('button');
          b.className = 'swipe-album-btn';
          var albumKey = document.createElement('span');
          albumKey.className = 'swipe-album-key';
          albumKey.textContent = String(idx + 1);
          b.appendChild(albumKey);
          b.appendChild(document.createTextNode(album.name));
          b.addEventListener('click', function () { swipeFileTo(album); });
          $swipeAlbums.appendChild(b);
        })(shown[i], i);
      }
    });
  }

  function swipeFileTo(album) {
    if (swipeBusy || swipeIndex >= swipePhotos.length) return;
    swipeBusy = true;
    var photo = swipePhotos[swipeIndex];
    if (isVideoEntry(photo)) $swipeVideo.pause();
    apiRequest('PUT', '/api/photos/' + photo.id + '/album', { album_id: album.id }, null);
    markReviewed(currentAlbumId, photo.id);
    swipeFiledCount++;
    toast('→ ' + album.name);
    // 向上飛出的歸檔動畫(跟刪/留區隔)
    $swipeCard.style.transition = '';
    $swipeCard.classList.add('animating');
    $swipeCard.style.transform = 'translateY(-900px) rotate(-8deg)';
    $swipeCard.style.opacity = '0';
    setTimeout(function () {
      swipeIndex++;
      showSwipeCard();
    }, 300);
  }

  function exitSwipeMode() {
    $swipeMode.classList.remove('active');
    document.body.style.overflow = '';
    // Clean up video
    $swipeVideo.pause();
    $swipeVideo.removeAttribute('src');
    if (swipeDeletedCount > 0) {
      toast('Deleted ' + swipeDeletedCount + ' items');
      openAlbum(currentAlbumId, currentAlbumName);
    }
  }

  function showSwipeCard() {
    if (swipeIndex >= swipePhotos.length) { showSwipeSummary(); return; }

    // Reset card position, keep HIDDEN until new content loads
    $swipeCard.classList.remove('animating');
    $swipeCard.style.transition = 'none';
    $swipeCard.style.transform = 'translateX(0) rotate(0deg)';
    $swipeCard.style.opacity = '0';
    $swipeStampKeep.style.opacity = '0';
    $swipeStampDelete.style.opacity = '0';
    void $swipeCard.offsetHeight;

    // Stop any playing video
    $swipeVideo.pause();
    $swipeVideo.removeAttribute('src');

    var photo = swipePhotos[swipeIndex];
    $swipeProgress.textContent = (swipeIndex + 1) + ' / ' + swipePhotos.length;

    var revealed = false;
    function reveal() {
      if (revealed) return;
      revealed = true;
      $swipeImg.onload = null;
      $swipeImg.onerror = null;
      $swipeCard.style.opacity = '1';
      void $swipeCard.offsetHeight;
      $swipeCard.style.transition = '';
      swipeBusy = false;
    }

    if (isVideoEntry(photo)) {
      $swipeImg.hidden = true;
      $swipeVideo.hidden = false;
      $swipeVideo.src = '/photos/' + photo.id + '/video.mp4';
      $swipeVideo.load();
      $swipeVideo.onloadeddata = function () {
        reveal();
        $swipeVideo.play().catch(function () {});
      };
      // Fallback reveal after timeout
      setTimeout(reveal, 3000);
    } else {
      $swipeVideo.hidden = true;
      $swipeImg.hidden = false;

      // Preload next image so transition feels instant
      if (swipeIndex + 1 < swipePhotos.length && !isVideoEntry(swipePhotos[swipeIndex + 1])) {
        (new Image()).src = '/photos/' + swipePhotos[swipeIndex + 1].id + '/photo.webp';
      }

      var newSrc = '/photos/' + photo.id + '/photo.webp';
      $swipeImg.onload = reveal;
      $swipeImg.onerror = reveal;
      $swipeImg.src = newSrc;
      if ($swipeImg.complete) reveal();
    }
  }

  function doSwipeAction(direction) {
    if (swipeBusy || swipeIndex >= swipePhotos.length) return;
    swipeBusy = true;
    var photo = swipePhotos[swipeIndex];
    var tx = direction === 'left' ? -1200 : 1200;
    var rot = direction === 'left' ? -25 : 25;

    // Pause video before swiping away
    if (isVideoEntry(photo)) $swipeVideo.pause();

    // Show stamp at full opacity
    if (direction === 'left') {
      $swipeStampDelete.style.opacity = '1';
    } else {
      $swipeStampKeep.style.opacity = '1';
    }

    $swipeCard.style.transition = '';
    $swipeCard.classList.add('animating');
    $swipeCard.style.transform = 'translateX(' + tx + 'px) rotate(' + rot + 'deg)';
    $swipeCard.style.opacity = '0';

    if (direction === 'left') {
      swipeDeletedCount++;
      apiRequest('DELETE', '/files/' + photo.id, null, null);
    } else {
      // Right swipe = keep — mark as reviewed
      markReviewed(currentAlbumId, photo.id);
    }

    setTimeout(function () {
      swipeIndex++;
      showSwipeCard();
    }, 350);
  }

  function showSwipeSummary() {
    $swipeStage.style.display = 'none';
    $swipeHint.style.display = 'none';
    $swipeActions.style.display = 'none';
    $swipeSummary.classList.add('visible');
    var kept = swipePhotos.length - swipeDeletedCount - swipeFiledCount;
    $swipeSummaryStats.innerHTML = 'Deleted: ' + swipeDeletedCount +
      (swipeFiledCount > 0 ? '<br>Filed: ' + swipeFiledCount : '') +
      '<br>Kept: ' + kept;
    $swipeProgress.textContent = 'Done!';
  }

  // Drag/touch handlers
  function swipeDragStart(e) {
    if (swipeBusy || swipeIndex >= swipePhotos.length) return;
    swipeDragging = true;
    swipeDragStartX = e.type === 'touchstart' ? e.touches[0].clientX : e.clientX;
    swipeDragX = 0;
    $swipeCard.classList.remove('animating');
    $swipeCard.style.transition = 'none';
  }

  function swipeDragMove(e) {
    if (!swipeDragging) return;
    e.preventDefault();
    var cx = e.type === 'touchmove' ? e.touches[0].clientX : e.clientX;
    swipeDragX = cx - swipeDragStartX;
    var rot = swipeDragX * 0.06;
    $swipeCard.style.transform = 'translateX(' + swipeDragX + 'px) rotate(' + rot + 'deg)';

    var pct = Math.min(Math.abs(swipeDragX) / 120, 1);
    if (swipeDragX < 0) {
      $swipeStampDelete.style.opacity = pct;
      $swipeStampKeep.style.opacity = '0';
    } else {
      $swipeStampKeep.style.opacity = pct;
      $swipeStampDelete.style.opacity = '0';
    }
  }

  function swipeDragEnd() {
    if (!swipeDragging) return;
    swipeDragging = false;
    $swipeCard.style.transition = '';
    if (Math.abs(swipeDragX) > 100) {
      doSwipeAction(swipeDragX < 0 ? 'left' : 'right');
    } else {
      // Snap back with animation
      $swipeCard.classList.add('animating');
      $swipeCard.style.transform = 'translateX(0) rotate(0deg)';
      $swipeStampKeep.style.opacity = '0';
      $swipeStampDelete.style.opacity = '0';
    }
  }

  $swipeCard.addEventListener('mousedown', swipeDragStart);
  document.addEventListener('mousemove', swipeDragMove);
  document.addEventListener('mouseup', swipeDragEnd);
  $swipeCard.addEventListener('touchstart', swipeDragStart, { passive: true });
  document.addEventListener('touchmove', swipeDragMove, { passive: false });
  document.addEventListener('touchend', swipeDragEnd);

  $swipeBtnDelete.addEventListener('click', function () { doSwipeAction('left'); });
  $swipeBtnKeep.addEventListener('click', function () { doSwipeAction('right'); });
  $swipeClose.addEventListener('click', exitSwipeMode);
  $swipeSummaryDone.addEventListener('click', exitSwipeMode);
  $galleryCleanup.addEventListener('click', enterSwipeMode);

  document.addEventListener('keydown', function (e) {
    if (!$swipeMode.classList.contains('active')) return;
    if (e.key === 'ArrowLeft') doSwipeAction('left');
    if (e.key === 'ArrowRight') doSwipeAction('right');
    if (e.key === 'Escape') exitSwipeMode();
    // 數字鍵 1-4 = 點對應的相簿快捷鍵(快分)
    if (e.key >= '1' && e.key <= '4' && $swipeAlbums) {
      var btn = $swipeAlbums.children[Number(e.key) - 1];
      if (btn) btn.click();
    }
  });

  // ── Init ──────────────────────────────────────────────

  function applyUser(user) {
    currentUser = user || null;
    saveAuthLocally(currentUser);
    updateAuthUI();
    loadFiles();
    if (currentUser) {
      loadStats();
      connectEvents();
      // 首次登入自動帶一輪導覽 (跳過也算看過, 不重複騷擾; Account 頁可重看)
      if (!localStorage.getItem(TOUR_DONE_KEY)) setTimeout(startTour, 900);
    }
  }

  // Confirm the cached/optimistic session against the server. /api/me re-verifies
  // the token and returns the REAL identity (or 401, which applyLoggedOut handles
  // via apiRequest). This collapses the three sources of truth — SDK, our cache,
  // and the server — into one, and fixes "cache says A but the token is B/dead".
  function reconcileAuth() {
    if (!getToken()) { applyLoggedOut(); return; }
    apiRequest('GET', '/api/me', null, function (me) {
      if (!me) return; // 401 already reset state via apiRequest's handler
      showAdminLinks(me);
      var changed = !currentUser || currentUser.userId !== me.userId;
      currentUser = {
        userId: me.userId,
        email: me.email,
        name: (currentUser && currentUser.name) || me.email,
        isAdmin: me.isAdmin,
        isProject: me.isProject,
      };
      saveAuthLocally(currentUser);
      updateAuthUI();
      var nav = document.getElementById('projectsNav');
      if (nav) nav.hidden = !me.isAdmin;
      if (changed) { loadFiles(); loadStats(); }
      connectEvents();
    });
  }

  // Step 1: Instantly restore from our own localStorage cache for ZERO-delay
  // login state on Ctrl+R. While the SDK is still mid-refresh there is no live
  // token YET — that's the normal return-visit path (access tokens only live
  // 4h, the refresh token lives 30 days), so keep painting the cached user and
  // let reconcileAuth/onAuthChange deliver the verdict instead of bouncing a
  // logged-in person to the landing page. Only a definitive "no session"
  // (SDK done, no token) drops the cache.
  var cached = loadCachedUser();
  var haveLiveToken = !!getToken();
  if (cached && (haveLiveToken || sdkBusy())) {
    currentUser = cached;
    updateAuthUI();
    loadFiles();
    loadStats();
  } else {
    if (cached && !haveLiveToken) saveAuthLocally(null); // drop stale session
    updateAuthUI();
    loadFiles();
  }

  // Show the page matching the current URL (default: folders)
  navigate(routeFromPath(), false);

  // Step 2: Always reconcile with the server (validates the token, corrects the
  // cache). Runs whether or not we had a cache — this is the authoritative check.
  // But judge the session on the FRESH token, not the one mid-renewal: wait out
  // the SDK's silent refresh first, or every return visit after the 4h access
  // token dies gets a bogus logout+login bounce.
  if (sdkBusy() && typeof letmeuse.whenReady === 'function') {
    letmeuse.whenReady().then(reconcileAuth);
  } else {
    reconcileAuth();
  }

  // Step 3: React to SDK auth changes. A truthy user = login/restore. A null
  // event only logs us out if our token is ALSO gone/expired (getToken() null),
  // so the SDK's transient init-null doesn't wipe a still-valid session — but a
  // real SDK logout now propagates instead of being silently ignored.
  waitForLetMeUse().then(function () {
    if (typeof letmeuse === 'undefined') return;

    letmeuse.onAuthChange(function (user) {
      if (user) {
        applyUser(user);
        checkAdmin();
      } else if (!getToken()) {
        applyLoggedOut();
      }
    });
  });
})();
