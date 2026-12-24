// Server-only configuration. Never import this module into browser code or
// return the configured address from an API. Empty/invalid config disables
// Super Admin; cached roles and client-supplied emails are not proof.
import { createHash } from 'node:crypto'

function normalizeEmail(value) {
  if (typeof value !== 'string') return ''
  const email = value.trim().toLowerCase()
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : ''
}
function matchesAdmin(email, envSource) {
  const configured = normalizeEmail(envSource.ADMIN_EMAIL)
  return !!configured && normalizeEmail(email) === configured
}

// Call only with Google's SERVER-VERIFIED userinfo, never req.body.profile.
export function getGoogleAdminAccess(profile, envSource = process.env) {
  return profile?.email_verified === true && !!profile?.sub && matchesAdmin(profile.email, envSource)
}

// Restore a previously linked Google account using its existing device
// ownership secret. Never rely on the public profile's `verified` flag alone.
export function getStoredAdminAccess(profile, secret, envSource = process.env) {
  if (!profile?.googleSub || !matchesAdmin(profile.googleEmailLower, envSource)) return false
  if (typeof secret !== 'string' || secret.length < 16 || secret.length > 256) return false
  const digest = createHash('sha256').update(secret).digest('hex')
  return profile.secretHash === digest || (Array.isArray(profile.googleDeviceSecretHashes) && profile.googleDeviceSecretHashes.includes(digest))
}
