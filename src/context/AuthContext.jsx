import React, { createContext, useContext, useState, useEffect, useRef } from 'react'
import { FAMILY_MEMBERS_CHANGED_EVENT, FAMILY_USER_STORAGE_KEY, LXK_PATIENT_PROFILE, getFamilyOwnerKey } from '../components/family/familyData.js'
import { updateAnonSession, clearAllGuestData } from '../lib/anonDB.js'

import { getOrCreateAnonymous, consumeAnonymous, publishIdentity, withIdentityLock, createGuestProfile } from '../../public/device-identity.js'

import { enrichRoleFields, ROLE_SUB_ADMIN, MEMBERSHIP_VIP_PRO } from '../lib/userRoles.js'

const AuthContext = createContext(null)

// ─── Vai trò (role) & Gói thành viên (membership) ─────────────────────────
// role: 'admin' (Super Admin — cố định theo cấu hình server) | 'sub_admin' | 'user'
// membership: 'vip_pro' | 'free'
// Lưu trực tiếp trong record user trong localStorage (cdoc_users), do
// Super Admin gán/thu hồi qua panel Quản Trị Vai Trò & Thành Viên.
const getUsers = () => { try { return JSON.parse(localStorage.getItem('cdoc_users') || '{}') } catch { return {} } }
const saveUsers = (u) => localStorage.setItem('cdoc_users', JSON.stringify(u))
const getSavedSession = () => { try { return JSON.parse(localStorage.getItem('cdoc_session') || 'null') } catch { return null } }
const saveSession = (s) => s ? localStorage.setItem('cdoc_session', JSON.stringify(s)) : localStorage.removeItem('cdoc_session')

// ─── "Khoá sở hữu" cho /api/user-profile (Mức 1) ──────────────────────────
// Sinh 1 LẦN DUY NHẤT cho mỗi uuid, lưu cục bộ, KHÔNG rời khỏi thiết bị trừ
// lúc gửi kèm request cập nhật tên — server dùng nó để xác nhận đúng "chủ"
// UUID đang cập nhật, chặn thiết bị khác tự đặt tên giả cho UUID không phải
// của họ (xem chú thích chi tiết trong api/user-profile.js).
const PROFILE_SECRET_PREFIX = 'cdoc_profile_secret:'
function getOrCreateProfileSecret(uuid) {
  if (!uuid) return null
  const key = `${PROFILE_SECRET_PREFIX}${uuid}`
  try {
    let secret = localStorage.getItem(key)
    if (!secret) {
      secret = (window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`)
      localStorage.setItem(key, secret)
    }
    return secret
  } catch {
    return null
  }
}

const syncPrimaryPatientNameInFamilyTree = (ownerId, name, avatar = '') => {
  const patientName = String(name || '').trim()
  const patientAvatar = String(avatar || '').trim()
  if (!ownerId || (!patientName && !patientAvatar)) return
  try {
    const ownerKey = getFamilyOwnerKey(ownerId)
    const byUser = JSON.parse(localStorage.getItem(FAMILY_USER_STORAGE_KEY) || '{}')
    const userPatients = byUser[ownerKey]
    const members = userPatients?.['LXK-2024']
    if (!Array.isArray(members)) return

    let changed = false
    const nextMembers = members.map(member => {
      if (member?.relation !== 'self' && member?.id !== LXK_PATIENT_PROFILE.id) return member
      const nextName = patientName || member.name
      const nextAvatar = patientAvatar || member.avatar_url
      if (member.name === nextName && member.avatar_url === nextAvatar && member.medicalRecord?.name === nextName && member.medicalRecord?.avatar_url === nextAvatar) return member
      changed = true
      return {
        ...member,
        name: nextName,
        ...(nextAvatar ? { avatar_url: nextAvatar } : {}),
        medicalRecord: member.medicalRecord ? {
          ...member.medicalRecord,
          name: nextName,
          avatar_initials: nextName.split(' ').slice(-2).map(w => w[0]).join('').toUpperCase(),
          ...(nextAvatar ? { avatar_url: nextAvatar } : {}),
        } : member.medicalRecord,
      }
    })
    if (!changed) return

    byUser[ownerKey] = { ...userPatients, 'LXK-2024': nextMembers }
    localStorage.setItem(FAMILY_USER_STORAGE_KEY, JSON.stringify(byUser))
    window.dispatchEvent(new CustomEvent(FAMILY_MEMBERS_CHANGED_EVENT, {
      detail: { patientId: 'LXK-2024', ownerId: ownerKey },
    }))
  } catch (e) { console.error('Profile-to-family sync error:', e) }
}

// Simulate Google OAuth — in production replace with real Google Sign-In SDK
// Returns a profile object mimicking what Google's ID token gives you
// ─── Google Identity Services (real OAuth popup) ──────────────────────────────
// Replace VITE_GOOGLE_CLIENT_ID in your .env with your actual OAuth 2.0 Client ID
// from https://console.cloud.google.com → APIs & Services → Credentials
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || ''

function googleOAuthPopup() {
  return new Promise((resolve, reject) => {
    if (!GOOGLE_CLIENT_ID) {
      reject(new Error('VITE_GOOGLE_CLIENT_ID chưa được cấu hình trong file .env'))
      return
    }

    // Wait for GSI library to load
    const tryInit = (retries = 20) => {
      if (typeof window.google === 'undefined' || !window.google?.accounts?.oauth2) {
        if (retries <= 0) { reject(new Error('Google Identity Services chưa tải xong')); return }
        setTimeout(() => tryInit(retries - 1), 200)
        return
      }

      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: GOOGLE_CLIENT_ID,
        scope: 'openid email profile',
        callback: async (tokenResponse) => {
          if (tokenResponse.error) {
            reject(new Error(tokenResponse.error_description || tokenResponse.error))
            return
          }
          try {
            // Fetch real user profile from Google People API
            const res = await fetch(
              `https://www.googleapis.com/oauth2/v3/userinfo`,
              { headers: { Authorization: `Bearer ${tokenResponse.access_token}` } }
            )
            if (!res.ok) throw new Error('Không lấy được thông tin tài khoản Google')
            const info = await res.json()
            resolve({
              accessToken: tokenResponse.access_token, // transient: never persisted
              email: info.email,
              name: info.name,
              given_name: info.given_name || '',
              family_name: info.family_name || '',
              picture: info.picture || '',
              provider: 'google',
              email_verified: info.email_verified ?? true,
              locale: info.locale || 'vi',
            })
          } catch (err) {
            reject(err)
          }
        },
        error_callback: (err) => {
          // User closed popup or denied permission — treat as cancellation
          reject(new Error(err?.message || 'Đăng nhập Google bị huỷ'))
        },
      })
      client.requestAccessToken({ prompt: 'select_account' })
    }

    tryInit()
  })
}

function simulateAppleOAuth() {
  return {
    email: 'user@icloud.com',
    name: 'Apple User',
    given_name: 'Apple',
    family_name: 'User',
    picture: `https://ui-avatars.com/api/?name=Apple+User&background=1c1c1e&color=fff&size=128&bold=true&rounded=true`,
    provider: 'apple',
    email_verified: true,
    locale: 'vi',
  }
}

// Legacy named accounts without a UUID get a random identifier once.
const generateAnonUUID = () => createGuestProfile().uuid

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [loading, setLoading] = useState(true)
  // needsProfileSetup = true right after first OAuth login, triggers setup modal
  const [needsProfileSetup, setNeedsProfileSetup] = useState(false)

  useEffect(() => {
    const init = async () => {
      // 1. Restore named session first
      const session = getSavedSession()
      if (session) {
        const users = getUsers()
        if (users[session.email]) {
          let restored = users[session.email]
          if (!restored.uuid) {
            restored = { ...restored, uuid: generateAnonUUID() }
            users[session.email] = restored
            saveUsers(users)
          }
          await consumeAnonymous(restored.uuid).catch(e => console.warn('Không hoàn tất được phiên nâng cấp trước đó:', e))
          publishIdentity(restored)
          // Never trust a cached admin flag. Recheck server configuration using
          // the existing device secret; offline/error/missing config => no admin.
          let isAdmin = false
          try {
            const res = await fetch('/api/user-profile', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(10000),
              body: JSON.stringify({ action: 'checkAdminAccess', uuid: restored.uuid, secret: getOrCreateProfileSecret(restored.uuid) }),
            })
            const data = await res.json().catch(() => ({}))
            isAdmin = res.ok && data.isAdmin === true
          } catch { /* fail closed, normal account can still restore */ }
          setUser({ ...restored, ...enrichRoleFields(restored, isAdmin) })
          setLoading(false)
          return
        }
      }
      // Create immediately on first visit, or restore the exact IndexedDB UID.
      try {
        const anon = await getOrCreateAnonymous()
        saveSession(null)
        publishIdentity(anon)
        setUser(anon)
      } catch (e) {
        console.error('Không khởi tạo được UID trong IndexedDB:', e)
      }
      setLoading(false)
    }
    init()
  }, [])

  useEffect(() => { if (user?.uuid) publishIdentity(user) }, [user?.uuid, user?.name, user?.userId])

  useEffect(() => {
    const onStorage = (event) => {
      if (!['cdoc_session', 'cdoc_active_identity'].includes(event.key)) return
      // A different tab changed accounts; remount all per-user game caches.
      window.location.reload()
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // ─── Đồng bộ TÊN của chính mình lên server theo UUID (best-effort) ───────
  // Không có bước này, LoginPage (trang Đăng ký) sẽ KHÔNG thể tự tra ra tên
  // của người giới thiệu (referrer) khi họ ở 1 thiết bị/trình duyệt khác —
  // vì trước giờ tên chỉ nằm trong localStorage/IndexedDB CỤC BỘ của chính
  // họ. Chạy lại mỗi khi uuid/tên đổi (debounce nhẹ qua ref để tránh spam
  // API lúc re-render liên tục); lỗi mạng bỏ qua, không chặn luồng chính.
  const lastSyncedProfileRef = useRef('')
  useEffect(() => {
    const uuid = user?.uuid
    const name = (user?.name || '').trim()
    if (!uuid || !name) return
    const key = `${uuid}:${name}`
    if (lastSyncedProfileRef.current === key) return
    lastSyncedProfileRef.current = key
    const secret = getOrCreateProfileSecret(uuid)
    if (!secret) return // localStorage không dùng được (vd Safari Private) -> bỏ qua, không có cách chứng minh sở hữu
    // Chỉ đánh dấu verified khi tên đến từ 1 provider OAuth đã xác thực danh
    // tính (Google/Apple) — tên tự gõ tay lúc đăng ký email/ẩn danh KHÔNG
    // được coi là verified (xem Mức 2).
    const verified = user?.provider === 'google' || user?.provider === 'apple'
    // User ID KHÔNG còn được hỏi lúc đăng ký nữa (chỉ đặt sau, từ màn Profile
    // qua updateUserId() bên dưới) — lần đồng bộ tên này không kèm userId.
    fetch('/api/user-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid, name, secret, verified }),
    })
      .catch(() => { /* ignore — không có mạng cũng không sao, thử lại ở lần đổi tên tiếp theo */ })
  }, [user?.uuid, user?.name, user?.provider])

  // ─── Đồng bộ NGƯỢC userId từ server nếu thiết bị này chưa có cục bộ ──────
  // Trường hợp: tài khoản tạo trước khi có tính năng User ID, hoặc lưu cục bộ
  // bị mất/thất bại ở lần trước — server (uuid -> userId) vẫn là nguồn sự
  // thật cuối cùng, nên khi phát hiện thiếu, hỏi lại 1 lần rồi cache vào
  // state + storage cục bộ. Best-effort, im lặng bỏ qua nếu lỗi mạng.
  const userIdReconcileRef = useRef('')
  useEffect(() => {
    const uuid = user?.uuid
    if (!uuid || user?.userId) return
    if (userIdReconcileRef.current === uuid) return
    userIdReconcileRef.current = uuid
    fetch(`/api/user-profile?uuid=${encodeURIComponent(uuid)}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!data?.userId) return
        setUser(u => (u && u.uuid === uuid && !u.userId) ? { ...u, userId: data.userId } : u)
        if (user?.isAnonymous) {
          updateAnonSession({ userId: data.userId }, uuid).catch(() => {})
        } else if (user?.email) {
          try {
            const users = getUsers()
            if (users[user.email]) { users[user.email].userId = data.userId; saveUsers(users) }
          } catch { /* ignore */ }
        }
      })
      .catch(() => { /* ignore */ })
  }, [user?.uuid, user?.userId])

  // ─── Đồng bộ NGƯỢC trạng thái duyệt API trả phí từ server ─────────────────
  // Admin duyệt/từ chối trên /api/user-profile (có thể ở 1 THIẾT BỊ KHÁC với
  // thiết bị của user, vì role/membership hiện tại chỉ lưu localStorage cục
  // bộ) — nên user cần tự "hỏi lại" server mỗi lần mở app để nhận đúng trạng
  // thái mới nhất, chừng nào còn đang ở trạng thái 'pending' cục bộ.
  const apiAccessReconcileRef = useRef('')
  useEffect(() => {
    const uuid = user?.uuid
    if (!uuid || user?.isAnonymous) return
    if (user?.apiAccessStatus !== 'pending') return
    if (apiAccessReconcileRef.current === uuid) return
    apiAccessReconcileRef.current = uuid
    fetch(`/api/user-profile?uuid=${encodeURIComponent(uuid)}`)
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        const status = data?.apiAccessStatus
        if (!status || status === user?.apiAccessStatus) return
        setUser(u => (u && u.uuid === uuid) ? { ...u, apiAccessStatus: status } : u)
        if (user?.email) {
          const users = getUsers()
          if (users[user.email]) { users[user.email].apiAccessStatus = status; saveUsers(users) }
        }
      })
      .catch(() => { /* ignore — thử lại ở lần mở app kế tiếp */ })
  }, [user?.uuid, user?.apiAccessStatus, user?.isAnonymous, user?.email])

  // Enrich and save a new or returning user, then set as current session
  const _finalize = (u, serverIsAdmin = false) => {
    const enriched = { ...u, ...enrichRoleFields(u, serverIsAdmin) }
    saveSession({ email: u.email })
    publishIdentity(enriched)
    setUser(enriched)
    return enriched
  }

  // Referrals must NEVER fork the UID. Resolve without deleting the guest;
  // a failed registration leaves the same guest and all their progress intact.
  const resolveUUIDForNewAccount = async () => (await getOrCreateAnonymous()).uuid

  // Create user from OAuth profile if first time, else merge only non-overridable fields
  const _upsertOAuth = async (oauthProfile) => {
    const users = getUsers()
    const existing = users[oauthProfile.email]

    if (!existing) {
      // First-time login: seed from Google/Apple profile
      const newUser = {
        ...(await getOrCreateAnonymous()),
        email: oauthProfile.email,
        uuid: await resolveUUIDForNewAccount(),
        isAnonymous: false,
        name: oauthProfile.name,                  // from Google
        given_name: oauthProfile.given_name,
        family_name: oauthProfile.family_name,
        avatar: oauthProfile.picture,             // Google photo
        googleAvatar: oauthProfile.picture,       // keep original; used in profile UI
        provider: oauthProfile.provider,
        email_verified: oauthProfile.email_verified,
        locale: oauthProfile.locale || 'vi',
        specialty: '',
        phone: '',
        profileComplete: false,                   // trigger profile-setup prompt
        password: null,
        patients: [],
        records: [],
        createdAt: new Date().toISOString(),
      }
      users[oauthProfile.email] = newUser
      saveUsers(users)
      await consumeAnonymous(newUser.uuid)
      setNeedsProfileSetup(true)              // show profile setup after login
      return _finalize(newUser)
    } else {
      // Returning user: refresh Google avatar in case it changed, but keep custom name if set
      const refreshed = {
        ...existing,
        uuid: existing.uuid || generateAnonUUID(), // backfill for accounts created before uuid existed
        googleAvatar: oauthProfile.picture,   // always sync latest Google photo
        // Only update avatar if user hasn't customised it
        avatar: existing.avatarCustomized ? existing.avatar : oauthProfile.picture,
      }
      users[oauthProfile.email] = refreshed
      saveUsers(users)
      return _finalize(refreshed)
    }
  }

  // Explicit switch to anonymous: reuse the one pending guest (if any).
  // A new UID is created only when the previous one was already linked.
  const loginAnonymous = () => withIdentityLock(async () => {
    const anon = await getOrCreateAnonymous()
    saveSession(null)
    publishIdentity(anon)
    setNeedsProfileSetup(false)
    setUser(anon)
    return anon
  })

  const loginWithGoogle = async () => {
    const profile = await googleOAuthPopup()
    return withIdentityLock(async () => {
      const users = getUsers()
      const existing = users[profile.email]
      // Existing accounts must not consume the pending guest for another user.
      const anon = existing?.uuid ? null : await getOrCreateAnonymous()
      const candidateUuid = existing?.uuid || anon.uuid
      const secret = getOrCreateProfileSecret(candidateUuid)
      if (!secret) throw new Error('Không lưu được khoá sở hữu trên thiết bị này.')
      const res = await fetch('/api/user-profile', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'loginWithGoogle', accessToken: profile.accessToken, uuid: candidateUuid, secret, existingAccount: !!existing?.uuid }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok || !data.uuid) throw new Error(data.error || 'Không liên kết được Google. UID ẩn danh vẫn được giữ nguyên.')
      // Do not silently rewrite an established local UID: old deployments may
      // already have multiple UIDs for this Google account; needs audited merge.
      if (existing?.uuid && existing.uuid !== data.uuid) {
        throw new Error('Tài khoản này có UID cũ khác UID trên server. Cần đối soát dữ liệu trước khi chuyển tài khoản.')
      }
      // Server authorized the submitted device secret for its canonical UID.
      localStorage.setItem(`${PROFILE_SECRET_PREFIX}${data.uuid}`, secret)
      const sameGuest = anon?.uuid === data.uuid
      const account = {
        ...(sameGuest ? anon : {}), ...existing,
        uuid: data.uuid, email: profile.email, provider: 'google',
        isAnonymous: false,
        name: existing?.name || profile.name,
        given_name: existing?.given_name || profile.given_name,
        family_name: existing?.family_name || profile.family_name,
        avatar: existing?.avatarCustomized ? existing.avatar : profile.picture,
        googleAvatar: profile.picture, email_verified: true,
        userId: data.userId || existing?.userId || (sameGuest ? anon?.userId : null),
        apiAccessStatus: data.apiAccessStatus || 'none',
        profileComplete: existing?.profileComplete || false,
        createdAt: existing?.createdAt || anon?.createdAt || new Date().toISOString(),
      }
      users[profile.email] = account
      saveUsers(users)
      if (sameGuest) await consumeAnonymous(data.uuid)
      setNeedsProfileSetup(!account.profileComplete)
      return _finalize(account, data.isAdmin === true)
    })
  }

  const loginWithApple = async () => {
    const profile = simulateAppleOAuth()
    return withIdentityLock(() => _upsertOAuth(profile))
  }

  // wantsApiAccess: true khi user tick "Tôi muốn dùng API trả phí" ở form
  // Đăng ký (LoginPage.jsx) — gửi yêu cầu lên server ngay sau khi tạo tài
  // khoản để Admin (có thể ở 1 thiết bị khác) thấy và duyệt.
  //
  // Mật khẩu giờ được ĐĂNG KÝ + KIỂM TRA Ở SERVER (xem api/user-profile.js —
  // action 'loginWithPassword' + field password khi POST tạo/đồng bộ hồ sơ),
  // không còn chỉ so sánh plaintext cục bộ như trước. Vẫn giữ tương thích
  // với tài khoản tạo TRƯỚC thay đổi này (chỉ tồn tại trong localStorage,
  // server chưa từng biết) — xem nhánh "Login" bên dưới.
  const loginWithEmail = (email, password, name = null, wantsApiAccess = false) => withIdentityLock(async () => {
    const users = getUsers()
    if (name) {
      // Register
      if (users[email]) throw new Error('Email đã tồn tại. Vui lòng đăng nhập.')
      const uuid = await resolveUUIDForNewAccount()
      const secret = getOrCreateProfileSecret(uuid)

      // Đăng ký hash mật khẩu ở server TRƯỚC khi lưu local — nếu server đã
      // có email này (vd đăng ký từ thiết bị khác trước đó) thì CHẶN LUÔN ở
      // đây, không tạo thêm 1 tài khoản local trùng email vô nghĩa.
      if (secret) {
        let res = null
        try {
          res = await fetch('/api/user-profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              uuid, name, secret, email, password,
              ...(wantsApiAccess ? { apiAccessRequest: true } : {}),
            }),
          })
        } catch (err) {
          // Lỗi MẠNG (offline, DNS...) — không chặn đăng ký, best-effort,
          // sẽ tự "migrate" mật khẩu lên server ở lần đăng nhập sau.
          console.warn('[loginWithEmail] Không gọi được server để đăng ký mật khẩu (offline?) — tiếp tục tạo tài khoản cục bộ:', err?.message)
        }
        if (res && !res.ok) {
          const data = await res.json().catch(() => ({}))
          // 4xx = lỗi do DỮ LIỆU người dùng nhập (email trùng, mật khẩu quá
          // ngắn...) -> PHẢI chặn đăng ký ở đây, không được âm thầm bỏ qua
          // rồi tạo tài khoản cục bộ với dữ liệu server sẽ không bao giờ
          // chấp nhận (gây lệch local/server vĩnh viễn).
          if (res.status >= 400 && res.status < 500) {
            throw new Error(data.error || 'Đăng ký thất bại — vui lòng kiểm tra lại thông tin.')
          }
          // 5xx (lỗi tạm thời phía server) -> không chặn, best-effort.
          console.warn('[loginWithEmail] Đăng ký mật khẩu server thất bại tạm thời (không chặn tạo tài khoản cục bộ):', data.error || res.status)
        }
      }

      const u = {
        email, name,
        uuid,
        given_name: name.split(' ').pop(),
        family_name: name.split(' ').slice(0, -1).join(' '),
        password,
        avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=6b3fd4&color=fff&size=128&bold=true&rounded=true`,
        googleAvatar: null,
        provider: 'email',
        specialty: '',
        phone: '',
        profileComplete: false,
        apiAccessStatus: wantsApiAccess ? 'pending' : 'none',
        patients: [], records: [],
        createdAt: new Date().toISOString(),
      }
      users[email] = u
      saveUsers(users)
      await consumeAnonymous(uuid)
      setNeedsProfileSetup(true)
      return _finalize(u)
    } else {
      // Login — ưu tiên xác thực qua SERVER trước (cho phép đăng nhập từ 1
      // thiết bị MỚI, chưa từng lưu tài khoản này trong localStorage). Nếu
      // server không xác nhận được (tài khoản tạo TRƯỚC khi có xác thực
      // server, hoặc mất mạng), fallback về so sánh cục bộ như trước, kèm
      // "migrate" ngầm mật khẩu lên server để lần sau không cần fallback nữa.
      let serverAuth = null
      try {
        const res = await fetch('/api/user-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'loginWithPassword', email, password }),
        })
        if (res.ok) serverAuth = await res.json()
      } catch (err) {
        console.warn('[loginWithEmail] Không gọi được server để đăng nhập (offline?) — thử fallback cục bộ:', err?.message)
      }

      let u = users[email]

      if (serverAuth?.ok) {
        // Server xác nhận đúng mật khẩu -> tin server, merge với bản ghi cục
        // bộ nếu có (giữ lại patients/records/avatar... chỉ có ở local),
        // hoặc dựng 1 bản ghi tối thiểu nếu đây là lần đầu đăng nhập trên
        // thiết bị này (trước đây trường hợp này KHÔNG login được).
        u = u
          ? { ...u, uuid: serverAuth.uuid || u.uuid, apiAccessStatus: serverAuth.apiAccessStatus || u.apiAccessStatus, userId: serverAuth.userId || u.userId }
          : {
              email, name: serverAuth.name || email.split('@')[0],
              uuid: serverAuth.uuid,
              given_name: '', family_name: '',
              password: null, // KHÔNG lưu plaintext cục bộ nữa cho tài khoản xác thực qua server
              avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(serverAuth.name || email)}&background=6b3fd4&color=fff&size=128&bold=true&rounded=true`,
              googleAvatar: null,
              provider: 'email',
              specialty: '', phone: '',
              profileComplete: !!serverAuth.name,
              apiAccessStatus: serverAuth.apiAccessStatus || 'none',
              userId: serverAuth.userId || null,
              patients: [], records: [],
              createdAt: new Date().toISOString(),
            }
        users[email] = u
        saveUsers(users)
        return _finalize(u)
      }

      // Fallback cục bộ (tài khoản tạo trước khi có xác thực server, hoặc
      // đang offline lúc server không xác nhận được).
      if (!u) throw new Error('Sai email hoặc mật khẩu, hoặc tài khoản không tồn tại.')
      if (u.password !== password) throw new Error('Sai email hoặc mật khẩu, hoặc tài khoản không tồn tại.')
      if (!u.uuid) {
        u = { ...u, uuid: generateAnonUUID() } // backfill for accounts created before uuid existed
      }
      users[email] = u
      saveUsers(users)

      // "Migrate" ngầm: tài khoản này đăng nhập cục bộ thành công nhưng
      // server chưa hề biết mật khẩu (chưa từng POST kèm password trước
      // đây) -> đăng ký lại lên server luôn, để lần đăng nhập sau (kể cả từ
      // thiết bị khác) dùng được server auth thay vì phải fallback nữa.
      const secret = getOrCreateProfileSecret(u.uuid)
      if (secret) {
        fetch('/api/user-profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uuid: u.uuid, name: u.name, secret, email, password }),
        }).catch(() => { /* best-effort, thử lại ở lần đăng nhập kế tiếp */ })
      }

      return _finalize(u)
    }
  })

  const logout = () => loginAnonymous().catch(error => {
    console.error('Không chuyển được sang ẩn danh:', error)
    window.alert('Không lưu được UID ẩn danh vào IndexedDB. Vui lòng cho phép lưu dữ liệu trang web rồi thử lại.')
  })

  // Called from ProfileSetupModal or Settings when user updates their info
  const updateProfile = (updates) => {
    const { uuid: ignoredUuid, anonUUID: ignoredLegacyUuid, ...safeUpdates } = updates
    updates = safeUpdates
    // Guest (anonymous) users have no email/localStorage record — persist to IndexedDB instead
    if (user?.isAnonymous) {
      const merged = { ...user, ...updates, profileComplete: true, isAnonymous: true, isAdmin: false }
      setUser(merged)
      updateAnonSession({ ...updates, profileComplete: true }, user.uuid).catch(e => console.warn('anonDB profile update failed', e))
      return merged
    }
    const users = getUsers()
    const existingUser = users[user.email] || {}
    const hasCustomAvatar = updates.avatar && updates.avatar !== existingUser.googleAvatar
    const avatarCustomized = typeof updates.avatarCustomized === 'boolean'
      ? updates.avatarCustomized
      : hasCustomAvatar || existingUser.avatarCustomized || false
    const updated = {
      ...existingUser,
      ...updates,
      avatarCustomized,
      profileComplete: true,
    }
    users[user.email] = updated
    saveUsers(users)
    syncPrimaryPatientNameInFamilyTree(user.uuid, updated.name, updated.avatar)
    const enriched = { ...updated, ...enrichRoleFields(updated, user.isAdmin) }
    setUser(enriched)
    return enriched
  }

  const dismissProfileSetup = () => {
    setNeedsProfileSetup(false)
    // Mark profile as "seen" so we don't re-prompt on refresh
    const users = getUsers()
    if (users[user?.email]) {
      users[user.email].profileComplete = true
      saveUsers(users)
      setUser(u => ({ ...u, profileComplete: true }))
    }
  }

  // ── Link/unlink an additional sign-in provider to the CURRENT account ───────
  // (different from loginWithGoogle/loginWithApple, which sign IN as that
  // provider's account — this attaches the provider to the account already
  // logged in, without switching sessions.)
  const linkProvider = async (providerName) => {
    if (!user || user.isAnonymous) throw new Error('No active account to link to')
    const profile = providerName === 'google' ? await googleOAuthPopup() : simulateAppleOAuth()

    const users = getUsers()
    // Guard: don't let someone link an account that's already a separate, distinct user
    if (profile.email && profile.email !== user.email && users[profile.email]) {
      throw new Error(
        providerName === 'google'
          ? 'Tài khoản Google này đã được dùng cho một hồ sơ khác.'
          : 'Tài khoản Apple này đã được dùng cho một hồ sơ khác.'
      )
    }

    const existingUser = users[user.email] || user
    const linkedProviders = Array.from(new Set([...(existingUser.linkedProviders || [existingUser.provider]), providerName]))
    const linkedAccounts = { ...(existingUser.linkedAccounts || {}), [providerName]: { email: profile.email, picture: profile.picture, name: profile.name } }

    const updated = { ...existingUser, linkedProviders, linkedAccounts }
    users[user.email] = updated
    saveUsers(users)
    const enriched = { ...updated, ...enrichRoleFields(updated, user.isAdmin) }
    setUser(enriched)
    return enriched
  }

  const unlinkProvider = (providerName) => {
    if (!user || user.isAnonymous) return user
    const users = getUsers()
    const existingUser = users[user.email] || user
    const currentLinked = existingUser.linkedProviders || [existingUser.provider]
    if (currentLinked.length <= 1) return user // always keep at least one provider linked

    const linkedProviders = currentLinked.filter(p => p !== providerName)
    const linkedAccounts = { ...(existingUser.linkedAccounts || {}) }
    delete linkedAccounts[providerName]

    const updated = { ...existingUser, linkedProviders, linkedAccounts }
    users[user.email] = updated
    saveUsers(users)
    const enriched = { ...updated, ...enrichRoleFields(updated, user.isAdmin) }
    setUser(enriched)
    return enriched
  }

  // ── Permanently delete the current account (everyone except Admin) ──────────
  // Removes the user record and related family-tree data, then logs out. Cannot be undone.
  const deleteAccount = () => {
    if (!user) return
    if (user.isAdmin) throw new Error('Không thể xoá tài khoản Quản trị viên.')

    if (user.isAnonymous) {
      // Guest account: wipe local IndexedDB progress entirely
      setUser(null)
      saveSession(null)
      return clearAllGuestData().catch(e => console.warn('anonDB clear failed', e))
    }

    const email = user.email
    // 1. Remove the account record itself
    const users = getUsers()
    delete users[email]
    saveUsers(users)

    // 2. Remove this account's Family Medical Tree data
    try {
      const ownerKey = getFamilyOwnerKey(user.uuid)
      const byUser = JSON.parse(localStorage.getItem(FAMILY_USER_STORAGE_KEY) || '{}')
      if (byUser[ownerKey]) {
        delete byUser[ownerKey]
        localStorage.setItem(FAMILY_USER_STORAGE_KEY, JSON.stringify(byUser))
      }
    } catch (e) { console.warn('Family tree cleanup failed', e) }

    // 3. End the session
    setUser(null)
    setNeedsProfileSetup(false)
    saveSession(null)
  }

  // ── Đặt User ID từ màn Profile (sau khi tài khoản/uuid đã tồn tại) ───────────
  // Dùng lại đúng /api/user-profile POST (đã hỗ trợ userId) — không cần
  // endpoint riêng. Validate định dạng ở client trước cho phản hồi nhanh,
  // server (USER_ID_REGEX + unique index + "chỉ set 1 lần") vẫn là điểm chặn
  // cuối cùng. CHỈ ĐƯỢC LƯU 1 LẦN DUY NHẤT — không cho đổi lại sau khi đã có
  // userId, để tránh lạm dụng (vd đổi liên tục để "chiếm" nhiều handle đẹp
  // rồi nhả ra, hoặc gây nhầm lẫn cho người đã lỡ chia sẻ User ID cũ).
  const updateUserId = async (newUserId) => {
    if (!user?.uuid) throw new Error('Chưa có tài khoản/UUID để đặt User ID.')
    if (user.userId) throw new Error('Bạn đã đặt User ID rồi — mỗi tài khoản chỉ được đặt User ID 1 lần duy nhất, không thể đổi lại.')
    const id = String(newUserId || '').trim()
    if (!/^[A-Za-z0-9_]{3,24}$/.test(id)) {
      throw new Error('User ID không hợp lệ — chỉ chữ không dấu, số, gạch dưới, 3-24 ký tự.')
    }
    const secret = getOrCreateProfileSecret(user.uuid)
    if (!secret) throw new Error('Không tạo được khoá sở hữu trên thiết bị này (thử tắt chế độ duyệt web riêng tư).')
    const verified = user.provider === 'google' || user.provider === 'apple'
    const res = await fetch('/api/user-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid: user.uuid, name: user.name || 'User', secret, verified, userId: id }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error || 'Không thể cập nhật User ID.')

    if (user.isAnonymous) {
      updateAnonSession({ userId: id }, user.uuid).catch(() => {})
    } else if (user.email) {
      const users = getUsers()
      const existing = users[user.email] || user
      users[user.email] = { ...existing, userId: id }
      saveUsers(users)
    }
    setUser(u => (u ? { ...u, userId: id } : u))
    return id
  }

  // ── Gửi/gửi lại yêu cầu dùng API trả phí — dùng từ màn Profile, cho tài
  // khoản THẬT đã tồn tại (khác với lúc Đăng ký, xem loginWithEmail ở trên,
  // nơi checkbox chỉ hỏi 1 lần lúc tạo tài khoản). Cho phép gọi lại kể cả khi
  // trạng thái hiện tại là 'rejected' (gửi yêu cầu lại) — chỉ chặn khi đã
  // 'approved' hoặc đang 'pending' rồi (tránh spam yêu cầu trùng).
  const requestApiAccess = async () => {
    if (!user?.uuid || user.isAnonymous) throw new Error('Cần có tài khoản thật (không phải khách) để dùng tính năng này.')
    if (user.apiAccessStatus === 'approved') throw new Error('Tài khoản của bạn đã được duyệt dùng API trả phí rồi.')
    if (user.apiAccessStatus === 'pending') throw new Error('Yêu cầu của bạn đang chờ Admin duyệt.')
    const secret = getOrCreateProfileSecret(user.uuid)
    if (!secret) throw new Error('Không tạo được khoá sở hữu trên thiết bị này (thử tắt chế độ duyệt web riêng tư).')
    const res = await fetch('/api/user-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid: user.uuid, name: user.name || 'User', secret, email: user.email, apiAccessRequest: true }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data?.error || 'Không gửi được yêu cầu.')

    if (user.email) {
      const users = getUsers()
      if (users[user.email]) { users[user.email].apiAccessStatus = 'pending'; saveUsers(users) }
    }
    setUser(u => (u ? { ...u, apiAccessStatus: 'pending' } : u))
    return 'pending'
  }


  const getAllUsers = () => Object.values(getUsers()).map(u => ({ ...u, ...enrichRoleFields(u, user?.isAdmin === true && u.uuid === user.uuid) }))

  // ── Quản trị Vai trò (Sub-Admin) & Gói thành viên (VIP Pro) ─────────────
  // Chỉ dùng bởi Super Admin (ADMIN_EMAIL ở server) từ panel Quản Trị Vai Trò & Thành
  // Viên trong nhóm menu Admin. Không cho phép đổi role của chính Super
  // Admin (role của Super Admin luôn cố định = 'admin' theo cấu hình server).
  const setUserRole = (email, role) => {
    if (!user?.isAdmin || !email || email === user.email) return false
    const users = getUsers()
    if (!users[email]) return false
    users[email] = { ...users[email], role: role === ROLE_SUB_ADMIN ? ROLE_SUB_ADMIN : 'user' }
    saveUsers(users)
    setUser(u => (u && u.email === email) ? { ...u, ...enrichRoleFields(users[email], u.isAdmin) } : u)
    return true
  }

  const setUserMembership = (email, membership) => {
    if (!user?.isAdmin || !email) return false
    const users = getUsers()
    if (!users[email]) return false
    users[email] = { ...users[email], membership: membership === MEMBERSHIP_VIP_PRO ? MEMBERSHIP_VIP_PRO : 'free' }
    saveUsers(users)
    setUser(u => (u && u.email === email) ? { ...u, ...enrichRoleFields(users[email], u.isAdmin) } : u)
    return true
  }

  return (
    <AuthContext.Provider value={{
      user, loading,
      needsProfileSetup, dismissProfileSetup,
      loginWithGoogle, loginWithApple, loginWithEmail, loginAnonymous,
      logout, updateProfile, linkProvider, unlinkProvider, deleteAccount,
      updateUserId, requestApiAccess,
      getAllUsers,
      setUserRole, setUserMembership,
    }}>
      {children}
    </AuthContext.Provider>
  )
}

export const useAuth = () => useContext(AuthContext)
