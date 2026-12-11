/**
 * 错题本 · 云端适配层
 *
 * 作用：把两个单文件页面里的 IndexedDB 读写，换成「WorkBuddy 账号登录 + 云存储」。
 * 页面本身的渲染代码不需要改——只把 dbGetAll / dbPut / dbDelete 的实现换掉即可。
 *
 * 数据布局（每个用户一份，互不可见）：
 *   users/<uid>/book.json      题目索引（只有标签和图片路径，很小，整份覆盖写）
 *   users/<uid>/img/*.jpg      题目原图与答案图，独立对象
 *
 * 这样做的原因：题目原图是 base64，直接塞进一份 JSON 会到几十 MB，
 * 每次保存都整份上传会非常慢。拆开之后索引只有几百字节，保存瞬间完成。
 */
;(function () {
  'use strict'

  // ---- 云应用公开配置（来自 workbuddy_cloud_service 开通结果）----
  var CONFIG = {
    endpoint: 'https://cuotiben-50853.app.workbuddy.host',
    oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
    publishableKey: 'wbpk_SeXNlIlgwStSIPn1p7meK8_TF9sAWaDvRwpZ1b3X1KY4hufmDghizJs'
  }

  var DOC_NAME = 'book.json'
  var URL_TTL = 3600
  var LEGACY_DB = 'SmartErrorBookDB'
  var LEGACY_STORE = 'questions'

  var cloud = null
  var session = null
  var items = []
  var saveChain = Promise.resolve()
  var saveError = null
  var signedAt = 0
  var onRefreshed = null

  function errText(e) {
    if (e && typeof e === 'object' && 'message' in e) return String(e.message)
    return String(e)
  }

  function uid() {
    return (session && session.user && session.user.id) || ''
  }

  // ==========================================
  // 登录态
  // ==========================================
  async function handleCallbackIfAny() {
    var url = new URL(location.href)
    var isCallback =
      url.searchParams.get('provider') === 'workbuddy' &&
      (url.searchParams.has('code') || url.searchParams.has('error'))

    if (!isCallback) return null

    var r = await cloud.auth.handleWorkBuddyCallback()
    for (var k of ['code', 'state', 'provider', 'error', 'error_description']) {
      url.searchParams.delete(k)
    }
    history.replaceState(null, '', url.pathname + url.search + url.hash)

    if (r && r.error) throw new Error(errText(r.error))
    return r && r.data ? r.data : null
  }

  async function readSession() {
    try {
      var r = await cloud.auth.getSession()
      if (r && r.error) {
        // 未登录不是错误，不该打断页面
        return null
      }
      return (r && r.data) || null
    } catch (e) {
      // 网络异常同样按未登录处理：至少让登录门渲染出来，而不是白屏
      return null
    }
  }

  async function login() {
    // redirectTo 必须是当前这个真实的 html 文件：
    // 静态托管没有 history fallback，指向不存在的路径会 404。
    var back = new URL(location.href)
    for (var k of ['code', 'state', 'provider', 'error', 'error_description']) {
      back.searchParams.delete(k)
    }
    var r = await cloud.auth.signInWithOAuth({
      provider: 'workbuddy',
      redirectTo: back.toString()
    })
    if (r && r.error) throw new Error(errText(r.error))
    if (!r || !r.data || !r.data.url) throw new Error('没有拿到授权地址')
    location.assign(r.data.url)
  }

  async function logout() {
    try {
      await cloud.auth.signOut()
    } catch (e) {
      /* 忽略：本地状态清掉即可 */
    }
    session = null
    items = []
    location.reload()
  }

  // ==========================================
  // 登录门（纯 DOM + 内联样式，不依赖 Tailwind）
  // ==========================================
  function showGate() {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div')
      wrap.id = 'ct-gate'
      wrap.innerHTML = [
        '<div style="position:fixed;inset:0;z-index:99999;background:#F6F7F5;display:flex;align-items:center;justify-content:center;padding:24px;font-family:Inter,\'Noto Sans SC\',system-ui,-apple-system,sans-serif;">',
        '  <div style="width:100%;max-width:360px;text-align:center;">',
        '    <div style="width:72px;height:72px;margin:0 auto 20px;border-radius:22px;background:#4A7C59;display:flex;align-items:center;justify-content:center;box-shadow:0 10px 24px rgba(74,124,89,.28);">',
        '      <svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.5-3 7.7-7 9-4-1.3-7-4.5-7-9V6z"/><path d="M9 12l2 2 4-4"/></svg>',
        '    </div>',
        '    <h1 style="margin:0 0 8px;font-size:20px;font-weight:700;color:#2B2B3D;letter-spacing:-.01em;">错题本</h1>',
        '    <p style="margin:0 0 26px;font-size:13px;line-height:1.7;color:#78716C;">登录后，孩子电脑上录的错题<br>家长手机上直接能看到</p>',
        '    <button id="ct-login-btn" type="button" style="width:100%;padding:14px 18px;border:0;border-radius:14px;background:#4A7C59;color:#fff;font-size:14px;font-weight:700;cursor:pointer;box-shadow:0 6px 16px rgba(74,124,89,.24);">使用 WorkBuddy 账号登录</button>',
        '    <p id="ct-gate-err" style="margin:14px 0 0;font-size:12px;line-height:1.6;color:#DC2626;display:none;"></p>',
        '    <p style="margin:18px 0 0;font-size:11px;line-height:1.7;color:#A8A29E;">错题图片保存在云端，换设备登录同一账号即可看到</p>',
        '  </div>',
        '</div>'
      ].join('')

      document.body.appendChild(wrap)

      var btn = document.getElementById('ct-login-btn')
      var errEl = document.getElementById('ct-gate-err')

      btn.addEventListener('click', async function () {
        btn.disabled = true
        btn.textContent = '正在跳转…'
        errEl.style.display = 'none'
        try {
          await login()
        } catch (e) {
          btn.disabled = false
          btn.textContent = '使用 WorkBuddy 账号登录'
          errEl.textContent = '登录失败：' + errText(e)
          errEl.style.display = 'block'
        }
      })

      // 登录会整页跳转，这里不会真正 resolve；保留以便将来做内嵌登录
      window.__ctGateResolve = resolve
    })
  }

  function hideGate() {
    var el = document.getElementById('ct-gate')
    if (el && el.parentNode) el.parentNode.removeChild(el)
  }

  // ==========================================
  // 轻提示（用于同步状态，不抢占页面自身的 toast）
  // ==========================================
  var tipTimer = null
  function tip(text, kind) {
    var el = document.getElementById('ct-tip')
    if (!el) {
      el = document.createElement('div')
      el.id = 'ct-tip'
      el.style.cssText =
        'position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:99998;' +
        'padding:9px 16px;border-radius:12px;font-size:12px;font-weight:600;' +
        "font-family:Inter,'Noto Sans SC',system-ui,sans-serif;color:#fff;pointer-events:none;" +
        'transition:opacity .25s;opacity:0;max-width:88vw;text-align:center;'
      document.body.appendChild(el)
    }
    el.textContent = text
    el.style.background = kind === 'error' ? '#DC2626' : '#4A7C59'
    el.style.opacity = '1'
    if (tipTimer) clearTimeout(tipTimer)
    tipTimer = setTimeout(function () {
      el.style.opacity = '0'
    }, kind === 'error' ? 3600 : 1600)
  }

  // ==========================================
  // 图片：dataURL -> 云对象；路径 -> 可访问地址
  // ==========================================
  function isDataUrl(v) {
    return typeof v === 'string' && v.indexOf('data:') === 0
  }

  function extOf(type) {
    var t = String(type || '')
    if (t.indexOf('png') >= 0) return 'png'
    if (t.indexOf('svg') >= 0) return 'svg'
    if (t.indexOf('webp') >= 0) return 'webp'
    if (t.indexOf('gif') >= 0) return 'gif'
    return 'jpg'
  }

  async function uploadDataUrl(dataUrl, kind) {
    var blob = await (await fetch(dataUrl)).blob()
    var ext = extOf(blob.type)
    var path = cloud.storage.userPath(
      uid(),
      'img/' + kind + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext
    )
    var res = await cloud.storage.upload(path, blob, {
      contentType: blob.type || 'image/jpeg',
      cacheControl: '3600'
    })
    if (res && res.error) throw new Error(errText(res.error))
    return path
  }

  async function signUrls(paths) {
    var map = {}
    var unique = paths.filter(function (p, i, a) {
      return p && a.indexOf(p) === i
    })
    if (!unique.length) return map
    var res = await cloud.storage.createSignedUrls(unique, URL_TTL)
    if (res && res.error) throw new Error(errText(res.error))
    var rows = (res && res.data) || []
    for (var i = 0; i < rows.length; i++) {
      var p = rows[i].path
      var u = rows[i].signedUrl || rows[i].signedURL
      if (p && u) map[p] = u
    }
    return map
  }

  /** 把对象上的 dataURL 上传成云对象，返回最终路径；已经是路径则原样返回 */
  async function ensureImagePath(obj, urlField, pathField, kind) {
    var value = obj[urlField]
    if (isDataUrl(value)) {
      var path = await uploadDataUrl(value, kind)
      obj[pathField] = path
      // 上传完换成签名地址，避免内存里一直压着 base64
      var urls = await signUrls([path])
      obj[urlField] = urls[path] || ''
      return path
    }
    if (!value) {
      obj[pathField] = ''
      return ''
    }
    return obj[pathField] || ''
  }

  // ==========================================
  // 读取 / 保存
  // ==========================================
  function docPath() {
    return cloud.storage.userPath(uid(), DOC_NAME)
  }

  function toRemote(q) {
    return {
      id: q.id,
      subject: q.subject,
      reason: q.reason,
      status: q.status,
      tag: q.tag || '',
      reflection: q.reflection || '',
      answerText: q.answerText || '',
      createdAt: q.createdAt || Date.now(),
      img: q.__img || '',
      aimg: q.__aimg || ''
    }
  }

  function fromRemote(q, urls) {
    return {
      id: q.id,
      subject: q.subject,
      reason: q.reason,
      status: q.status,
      tag: q.tag || '',
      reflection: q.reflection || '',
      answerText: q.answerText || '',
      createdAt: q.createdAt || Date.now(),
      questionImg: q.img ? urls[q.img] || '' : '',
      answerImg: q.aimg ? urls[q.aimg] || '' : '',
      __img: q.img || '',
      __aimg: q.aimg || ''
    }
  }

  async function fetchDoc() {
    var p = docPath()
    var ex = await cloud.storage.exists(p)
    if (ex && ex.error) throw new Error(errText(ex.error))
    if (!ex || !ex.data) return null

    var res = await cloud.storage.download(p)
    if (res && res.error) throw new Error(errText(res.error))
    var text = await res.data.text()
    if (!text || !text.trim()) return null
    var doc = JSON.parse(text)
    return Array.isArray(doc.questions) ? doc.questions : []
  }

  async function loadAll() {
    var remote = await fetchDoc()
    signedAt = Date.now()
    if (!remote) {
      items = []
      return []
    }

    var paths = []
    remote.forEach(function (q) {
      if (q.img) paths.push(q.img)
      if (q.aimg) paths.push(q.aimg)
    })
    var urls = await signUrls(paths)

    items = remote.map(function (q) {
      return fromRemote(q, urls)
    })
    items.sort(function (a, b) {
      return b.createdAt - a.createdAt
    })
    return items.slice()
  }

  async function writeDoc() {
    var doc = {
      version: 2,
      updatedAt: Date.now(),
      questions: items.map(toRemote)
    }
    var body = new Blob([JSON.stringify(doc)], { type: 'application/json' })
    var res = await cloud.storage.upload(docPath(), body, {
      contentType: 'application/json',
      cacheControl: '0',
      upsert: true
    })
    if (res && res.error) throw new Error(errText(res.error))
  }

  /** 串行化保存，避免连续操作互相覆盖 */
  function save() {
    saveChain = saveChain.then(
      function () {
        return writeDoc()
      },
      function () {
        return writeDoc()
      }
    )
    saveChain = saveChain.then(
      function () {
        saveError = null
      },
      function (e) {
        saveError = errText(e)
        tip('保存失败：' + saveError, 'error')
      }
    )
    return saveChain
  }

  // ==========================================
  // 对外接口（顶替原来的 IndexedDB 三个函数）
  // ==========================================
  async function put(item) {
    await ensureImagePath(item, 'questionImg', '__img', 'q')
    await ensureImagePath(item, 'answerImg', '__aimg', 'a')

    var idx = -1
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === item.id) {
        idx = i
        break
      }
    }
    if (idx >= 0) items[idx] = item
    else items.unshift(item)

    await save()
  }

  async function del(id) {
    var target = null
    for (var i = 0; i < items.length; i++) {
      if (items[i].id === id) {
        target = items[i]
        break
      }
    }
    items = items.filter(function (q) {
      return q.id !== id
    })
    await save()

    var orphan = []
    if (target && target.__img) orphan.push(target.__img)
    if (target && target.__aimg) orphan.push(target.__aimg)
    if (orphan.length) {
      try {
        await cloud.storage.remove(orphan)
      } catch (e) {
        /* 图片清理失败不影响主流程 */
      }
    }
  }

  async function getAll() {
    return items.slice()
  }

  // ==========================================
  // 本地旧数据迁移（之前存在 IndexedDB 里的错题）
  // ==========================================
  function readLegacyLocal() {
    return new Promise(function (resolve) {
      var req
      try {
        req = indexedDB.open(LEGACY_DB, 1)
      } catch (e) {
        resolve([])
        return
      }
      req.onupgradeneeded = function (e) {
        var d = e.target.result
        if (!d.objectStoreNames.contains(LEGACY_STORE)) {
          d.createObjectStore(LEGACY_STORE, { keyPath: 'id' })
        }
      }
      req.onerror = function () {
        resolve([])
      }
      req.onsuccess = function (e) {
        var d = e.target.result
        if (!d.objectStoreNames.contains(LEGACY_STORE)) {
          d.close()
          resolve([])
          return
        }
        var tx = d.transaction(LEGACY_STORE, 'readonly')
        var all = tx.objectStore(LEGACY_STORE).getAll()
        all.onsuccess = function () {
          resolve(all.result || [])
        }
        all.onerror = function () {
          resolve([])
        }
        tx.oncomplete = function () {
          d.close()
        }
      }
    })
  }

  async function migrateLocalOnce() {
    var flagKey = 'ct_cloud_migrated_' + uid()
    if (localStorage.getItem(flagKey)) return 0

    var local = await readLegacyLocal()
    localStorage.setItem(flagKey, '1')
    if (!local.length) return 0

    for (var i = 0; i < local.length; i++) {
      var q = local[i]
      if (!q || !q.id || !q.questionImg) continue
      await ensureImagePath(q, 'questionImg', '__img', 'q')
      await ensureImagePath(q, 'answerImg', '__aimg', 'a')
      items.push(q)
    }
    await save()
    return local.length
  }

  // ==========================================
  // 启动
  // ==========================================
  async function boot() {
    if (!window.WorkBuddyCloud) {
      throw new Error('云服务 SDK 未加载，请检查网络后刷新')
    }

    cloud = window.WorkBuddyCloud.createWorkBuddyCloud(CONFIG)

    try {
      await handleCallbackIfAny()
    } catch (e) {
      tip('登录回调处理失败：' + errText(e), 'error')
    }

    session = await readSession()

    if (!session) {
      await showGate()
      return null
    }

    hideGate()
    return session
  }

  window.CT = {
    boot: boot,
    login: login,
    logout: logout,
    getAll: getAll,
    put: put,
    del: del,
    loadAll: loadAll,
    migrateLocalOnce: migrateLocalOnce,
    /** 页面注册回调：签名地址过期自动续签后，用它把新数据刷回界面 */
    onRefreshed: function (fn) {
      onRefreshed = fn
    },
    getUser: function () {
      return session && session.user ? session.user : null
    },
    isSignedIn: function () {
      return !!session
    },
    lastError: function () {
      return saveError
    },
    tip: tip
  }

  // ==========================================
  // 签名地址 1 小时过期：回到前台时自动续签，避免图片裂掉
  // ==========================================
  var REFRESH_AFTER = 40 * 60 * 1000

  document.addEventListener('visibilitychange', async function () {
    if (document.visibilityState !== 'visible') return
    if (!session) return
    if (Date.now() - signedAt < REFRESH_AFTER) return

    try {
      var list = await loadAll()
      if (typeof onRefreshed === 'function') onRefreshed(list)
    } catch (e) {
      /* 续签失败就保持原样，不打断使用 */
    }
  })
})()
