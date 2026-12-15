(() => {
  'use strict';
  const CHANNEL = 'shipping.scan.v1';
  const $ = id => document.getElementById(id);
  const live = $('live');
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('id');
  const from = params.get('from');
  const mode = params.get('mode');
  const parentWin = window.opener;
  // 固定できる環境では実際のGAS iframeオリジンを列挙し、発信元を社内用に限定可能。
  // 例: ['https://xxxxx-script.googleusercontent.com']（パス・末尾スラッシュなし）
  const PINNED_GAS_ORIGINS = [];
  const valid = window.isSecureContext && self === top &&
    params.get('v') === '1' && /^[0-9a-f]{32}$/.test(id || '') &&
    (mode === 'coda' || mode === 'both') &&
    /^https:\/\/(?:script\.google\.com|(?:[a-z0-9-]+-)?script\.googleusercontent\.com)$/.test(from || '') &&
    (!PINNED_GAS_ORIGINS.length || PINNED_GAS_ORIGINS.includes(from));
  const originalHint = $('guide').textContent;
  let linked = false;
  let phase = 'idle';
  let run = null;
  let outgoing = '';
  let deliveryTimer = 0;
  let readyTimer = 0;
  let lastError = '-';
  let probeStatus = '未実施';
  let lastSetting = '-';
  let libraryLoad = null;
  let aborted = false;

  function status(text, hint, error = false) {
    $('status').textContent = text;
    $('status').dataset.state = error ? 'error' : 'normal';
    $('guide').textContent = hint || '';
    $('guide').hidden = !hint;
    report();
  }

  function report() {
    $('report').textContent = [
      '読取画面 v1 / ' + phase, 'GAS連携: ' + (linked ? '接続済' : '未確認'),
      '安全な接続: ' + String(window.isSecureContext),
      'カメラAPI: ' + (navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? 'あり' : 'なし'),
      'Quagga: ' + (window.Quagga ? '0.12.1' : '未読込'),
      '設定: ' + lastSetting, '接続テスト: ' + probeStatus, 'エラー: ' + lastError
    ].join('\n');
  }

  function post(kind, code) {
    if (!valid || !parentWin) return false;
    try {
      if (parentWin.closed) return false;
      const data = { channel: CHANNEL, kind, id };
      if (kind === 'result') data.code = code;
      parentWin.postMessage(data, from);
      return true;
    } catch (_) { return false; }
  }

  function setButtons(retry) {
    $('retry').hidden = !retry;
    $('light').hidden = !retry;
    $('probe').hidden = !retry;
  }

  function stopTracks(stream) {
    if (!stream || !stream.getTracks) return;
    for (const track of stream.getTracks()) {
      try { track.stop(); } catch (_) {}
    }
  }

  // 一時停止・エラー・成功・離脱は必ず同じ解放経路を通す。
  function release(r) {
    if (!r || run !== r) return;
    run = null;
    clearTimeout(r.watch);
    const videos = Array.from(live.querySelectorAll('video'));
    const streams = videos.map(v => v.srcObject);
    if (r.track && r.onEnd) r.track.removeEventListener('ended', r.onEnd);
    if (r.startedInit) {
      try { window.Quagga.offDetected(r.detected); } catch (_) {}
      try { window.Quagga.stop(); } catch (_) {}
    }
    if (r.track) { try { r.track.stop(); } catch (_) {} }
    streams.forEach(stopTracks);
    for (const video of videos) {
      try { video.pause(); video.srcObject = null; } catch (_) {}
    }
    live.textContent = '';
  }

  function explain(error) {
    const msg = String(error && error.message || error || '');
    const n = error && error.name;
    const name = (!n || n === 'Error') && /not allowed|permission denied|denied permission/i.test(msg)
      ? 'NotAllowedError' : n || 'Error';
    lastError = name;
    const advice = {
      NotAllowedError: 'カメラの利用が許可されていません。端末とこのサイトのカメラ権限を確認してください。',
      PermissionDeniedError: 'ブラウザーのカメラ権限を確認してください。',
      SecurityError: 'この画面ではカメラを使用できません。ブラウザーの設定を確認してください。',
      NotFoundError: 'カメラが見つかりません。接続を確認してください。',
      NotReadableError: 'カメラを使用できません。他のカメラアプリを終了して再試行してください。',
      OverconstrainedError: '撮影条件に合うカメラがありません。軽量設定を試してください。',
      AbortError: 'カメラが中断されました。もう一度起動してください。',
      CameraAPI: 'カメラを利用できません。ブラウザーでHTTPSページを開いてください。',
      LibraryError: '読み取り用ライブラリを取得できません。通信状況を確認してください。',
      WaitTimeout: 'カメラの応答がありません。権限の確認画面が出ている場合は回答してください。'
    };
    return advice[name] || 'カメラの起動に失敗しました。接続テストをお試しください。';
  }

  function fault(name) { return Object.assign(new Error(name), {name}); }

  function fail(r, error) {
    if (r !== run) return;
    release(r);
    if (aborted) return;
    phase = 'error';
    const text = explain(error);
    status(text, '出荷画面で番号を手入力することもできます。', true);
    setButtons(true);
  }

  // 検出時にカメラを解放。番号はURL、Cookie、ストレージ、ログに記録しない。
  function finish(code) {
    outgoing = code;
    $('number').value = code;
    $('screen').hidden = true;
    setButtons(false);
    deliver();
  }

  function showBackup(text) {
    phase = 'backup';
    clearInterval(deliveryTimer);
    $('fallback').hidden = false;
    $('again').hidden = !parentWin || !valid;
    $('back').hidden = false;
    status(text, '番号をコピーして元のタブへ戻り、入力欄を確認してください。空欄の場合だけ貼り付けてください。', true);
  }

  function deliver() {
    if (!outgoing || aborted || phase === 'accepted') return;
    phase = 'sending';
    clearInterval(deliveryTimer);
    $('fallback').hidden = $('back').hidden = true;
    status('読み取りました。出荷画面に戻ります…', '');
    let tries = 0;
    function send() {
      if (phase !== 'sending') return;
      if (++tries > 5) { showBackup('出荷画面の受信を確認できませんでした。'); return; }
      if (!post('result', outgoing)) showBackup('元のタブに接続できません。');
    }
    deliveryTimer = setInterval(send, 550);
    send();
  }

  function closePage() {
    clearInterval(readyTimer);
    clearInterval(deliveryTimer);
    // 自動で閉じられないときのため、戻り先を先に表示しておく。
    $('back').hidden = false;
    try { if (parentWin && !parentWin.closed) parentWin.focus(); } catch (_) {}
    try { window.close(); } catch (_) {}
  }

  function cancel() {
    if (phase !== 'accepted') post('cancel');
    aborted = true;
    if (run) release(run);
    $('screen').hidden = true;
    setButtons(false);
    $('again').hidden = true;
    status('元の出荷画面に戻ってください。', '自動で戻らない場合は、このタブを閉じてください。');
    closePage();
  }

  // 旧GAS版と同じライブラリ・同じ整合性ハッシュ。端末では読み取りにのみ使用。
  function loadReader() {
    if (window.Quagga && typeof window.Quagga.init === 'function') return Promise.resolve();
    if (!libraryLoad) {
      libraryLoad = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.crossOrigin = 'anonymous';
        script.referrerPolicy = 'no-referrer';
        script.integrity = 'sha512-bCsBoYoW6zE0aja5xcIyoCDPfT27+cGr7AOCqelttLVRGay6EKGQbR6wm6SUcUGOMGXJpj+jrIpMS6i80+kZPw==';
        script.src = 'https://cdnjs.cloudflare.com/ajax/libs/quagga/0.12.1/quagga.min.js';
        script.onload = () => window.Quagga ? resolve() : reject(fault('LibraryError'));
        script.onerror = () => reject(fault('LibraryError'));
        document.head.appendChild(script);
      }).catch(err => { libraryLoad = null; throw err; });
    }
    return libraryLoad;
  }

  function parseDetection(result) {
    const v = result && result.codeResult;
    if (!v || typeof v.code !== 'string' || v.code.length > 132) return '';
    const fmt = String(v.format || '').toLowerCase();
    let code = v.code.normalize('NFKC').trim();
    if (fmt === 'codabar') {
      // CODABARの開始・終了文字 A〜D だけを除去。Code 128では消さない。
      code = code.replace(/^[A-D]([0-9]+(?:-[0-9]+)*)[A-D]$/i, '$1');
      if (mode === 'coda') code = code.replace(/-/g, '');
      if (!/^\d+(?:-\d+)*$/.test(code)) return '';
    } else if (fmt !== 'code_128' || mode !== 'both') return '';
    return code.length <= 128 && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(code) ? code : '';
  }

  function begin(light = false, probe = false) {
    if (!valid || aborted || run || outgoing || document.hidden) return;
    const r = { startedInit: false, previous: '', time: 0, track: null };
    run = r;
    phase = 'starting';
    lastSetting = probe ? '接続テスト' : light ? '640×480 希望' : '1280×720 希望';
    lastError = '-';
    setButtons(false);
    status(probe ? 'カメラ接続を確認しています…' : 'カメラを起動しています…', '確認画面が出たらカメラの使用を許可してください。');
    r.watch = setTimeout(() => {
      if (run !== r) return;
      if (r.startedInit) {
        // Quaggaの初期化が未完了なら、同じインスタンス上で並行して再初期化しない。
        r.expired = true;
        status(explain(fault('WaitTimeout')), '応答がなければ「戻る」で元の画面に戻り、再度読み取りを開いてください。', true);
      } else {
        if (probe) probeStatus = 'タイムアウト';
        fail(r, fault(probe ? 'WaitTimeout' : 'LibraryError'));
      }
    }, 20000);
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw fault('CameraAPI');
      if (probe) {
        navigator.mediaDevices.getUserMedia({ video:true, audio:false }).then(stream => {
          stopTracks(stream);
          if (r !== run) return;
          release(r);
          probeStatus = '成功・解放済'; phase = 'idle';
          setButtons(true);
          status('カメラに接続できました。', '「カメラを再試行」を押してください。');
        }, error => { if (run === r) { probeStatus = '失敗'; fail(r, error); } });
        return;
      }
      loadReader().then(() => {
        if (r !== run) return;
        const video = document.createElement('video');
        video.playsInline = true;
        video.muted = true;
        video.autoplay = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        live.appendChild(video);
        const q = window.Quagga;
        r.detected = result => {
          if (r !== run || phase !== 'live' || document.hidden) return;
          const code = parseDetection(result);
          if (!code) { r.previous = ''; return; }
          const now = performance.now();
          if (r.previous !== code || now - r.time > 1500) {
            r.previous = code;
            r.time = now;
            return;
          }
          if (now - r.time < 40) return;
          phase = 'matched';
          // onDetectedのスタックを抜けてから停止する。
          Promise.resolve().then(() => {
            if (run !== r) return;
            release(r);
            finish(code);
          });
        };
        r.startedInit = true;
        q.onDetected(r.detected);
        q.init({
          inputStream: { type:'LiveStream', target:live, constraints:{
            facingMode:'environment', width:{ideal:light ? 640:1280}, height:{ideal:light ? 480:720}
          }},
          numOfWorkers: 0, frequency: 10, locate:true,
          locator: {patchSize:'medium', halfSample:true},
          decoder: { readers: mode === 'coda' ? ['codabar_reader'] : ['codabar_reader','code_128_reader'] }
        }, error => {
          if (r !== run) {
            // 離脱・中止後に権限応答が届くケース。古い映像だけを解放。
            if (aborted || !run) {
              try { q.stop(); } catch (_) {}
              stopTracks(video.srcObject);
            }
            return;
          }
          if (error || r.expired || r.interrupted || document.hidden) {
            fail(r, error || fault(r.expired ? 'WaitTimeout' : 'AbortError')); return;
          }
          try {
            clearTimeout(r.watch);
            r.track = q.CameraAccess && q.CameraAccess.getActiveTrack ? q.CameraAccess.getActiveTrack() : null;
            r.onEnd = () => { if (r === run) fail(r, fault('NotReadableError')); };
            if (r.track) r.track.addEventListener('ended', r.onEnd);
            phase = 'live';
            q.start();
            status('バーコードを枠に合わせてください', originalHint);
          } catch (e) { fail(r, e); }
        });
      }).catch(e => fail(r, e));
    } catch (e) { fail(r, e); }
  }

  window.addEventListener('message', event => {
    const m = event.data;
    if (aborted || !valid || !parentWin || event.source !== parentWin || event.origin !== from ||
        !m || m.channel !== CHANNEL || m.id !== id) return;
    if (m.kind === 'linked' && !linked) {
      linked = true;
      clearInterval(readyTimer);
      report();
      if (phase === 'connecting') begin();
    } else if (m.kind === 'accepted' && outgoing && (phase === 'sending' || phase === 'backup')) {
      phase = 'accepted';
      $('fallback').hidden = true;
      status('番号を出荷画面に反映しました。', '自動で戻らない場合は、このタブを閉じてください。');
      closePage();
    } else if (m.kind === 'rejected' && outgoing && phase === 'sending') {
      showBackup('出荷画面に番号を反映できませんでした。');
      $('again').hidden = true;
    }
  });

  $('cancel').addEventListener('click', cancel);
  $('back').addEventListener('click', cancel);
  $('retry').addEventListener('click', () => begin());
  $('light').addEventListener('click', () => begin(true));
  $('again').addEventListener('click', deliver);
  $('probe').addEventListener('click', () => begin(false, true));
  $('info').addEventListener('toggle', report);
  $('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(outgoing);
      $('copy').textContent = 'コピーしました';
    } catch (_) {
      $('number').select();
      $('number').setSelectionRange(0, outgoing.length);
      $('copy').textContent = '番号を長押ししてコピーしてください';
    }
  });

  function suspend() {
    if (!run) return;
    if (phase === 'starting' && run.startedInit) {
      run.interrupted = true;
      live.querySelectorAll('video').forEach(v => stopTracks(v.srcObject));
      return;
    }
    fail(run, fault('AbortError'));
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else if (phase === 'connecting' && linked) begin();
  });
  window.addEventListener('pagehide', () => {
    // 結果送信中の閉じる操作は、送達済みのメッセージと競合させない。
    if (!outgoing && !aborted) post('cancel');
    aborted = true;
    clearInterval(readyTimer); clearInterval(deliveryTimer);
    if (run) release(run);
  });

  if (!valid) {
    $('screen').hidden = true;
    status('出荷情報登録画面から開いてください。', '出荷画面の「バーコード読み取り」を押すとカメラが起動します。');
    return;
  }
  phase = 'connecting';
  status('出荷画面に接続しています…', '');
  let checks = 0;
  function connect() {
    if (linked || aborted) return;
    if (++checks > 10 || !post('ready')) {
      clearInterval(readyTimer);
      if (phase !== 'connecting') return;
      phase = 'disconnected';
      status('出荷画面との接続を確認できません。', 'カメラを起動して読み取り、番号をコピーして元のタブへ戻ることもできます。', true);
      $('retry').textContent = 'カメラを起動';
      setButtons(true);
    }
  }
  readyTimer = setInterval(connect, 350);
  connect();
})();
