import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getGoogleAdminAccess, getStoredAdminAccess } from '../api/_lib/adminAccess.js'
import { enrichRoleFields } from '../src/lib/userRoles.js'

const env = { ADMIN_EMAIL: ' Owner@Example.com ' }
const profile = { sub: 'verified-google-subject', email: 'owner@example.com', email_verified: true }
const secret = 'existing-random-device-secret-123'
const digest = createHash('sha256').update(secret).digest('hex')
const stored = { googleSub: profile.sub, googleEmailLower: profile.email, googleDeviceSecretHashes: [digest] }

test('server admin requires a single configured email and verified Google identity', () => {
  assert.equal(getGoogleAdminAccess(profile, env), true)
  for (const ADMIN_EMAIL of ['', ' ', undefined, 'not-an-email', 'owner@example.com,other@example.com']) {
    assert.equal(getGoogleAdminAccess(profile, { ADMIN_EMAIL }), false)
  }
  for (const user of [null, {}, { ...profile, sub: '' }, { ...profile, email_verified: false }, { ...profile, email: 'other@example.com' }]) {
    assert.equal(getGoogleAdminAccess(user, env), false)
  }
})

test('restore requires linked Google subject plus proof of device ownership; config changes revoke access', () => {
  assert.equal(getStoredAdminAccess(stored, secret, env), true)
  assert.equal(getStoredAdminAccess({ ...stored, googleDeviceSecretHashes: [], secretHash: digest }, secret, env), true)
  assert.equal(getStoredAdminAccess(stored, 'wrong-device-secret-1234', env), false)
  assert.equal(getStoredAdminAccess(stored, secret, {}), false)
  assert.equal(getStoredAdminAccess(stored, secret, { ADMIN_EMAIL: 'new-owner@example.com' }), false)
  assert.equal(getStoredAdminAccess({ email: profile.email, verified: true, secretHash: digest }, secret, env), false)
  assert.equal(getStoredAdminAccess({ ...stored, googleSub: '' }, secret, env), false)
  assert.equal(getStoredAdminAccess(null, secret, env), false)
})

test('cached role/isAdmin cannot grant Super Admin, including guests or non-boolean responses', () => {
  const cached = { role: 'admin', isAdmin: true }
  assert.equal(enrichRoleFields(cached).isAdmin, false)
  assert.equal(enrichRoleFields(cached).role, 'user')
  assert.equal(enrichRoleFields(cached, 'true').isAdmin, false)
  assert.equal(enrichRoleFields({ ...cached, isAnonymous: true }, true).isAdmin, false)
  assert.equal(enrichRoleFields(cached, true).role, 'admin')
  assert.equal(enrichRoleFields({ role: 'sub_admin', membership: 'vip_pro' }).isSubAdmin, true)
  assert.equal(enrichRoleFields({ role: 'sub_admin', membership: 'vip_pro' }).isVIPPro, true)
})
