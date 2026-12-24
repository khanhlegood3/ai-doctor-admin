// Server confirmation controls Super Admin. A cached `role: admin` or
// `isAdmin: true` must never survive restore without fresh confirmation.
export const ROLE_SUB_ADMIN = 'sub_admin'
export const MEMBERSHIP_VIP_PRO = 'vip_pro'
export function enrichRoleFields(user, serverIsAdmin = false) {
  const isAdmin = serverIsAdmin === true && !user?.isAnonymous
  const role = isAdmin ? 'admin' : user?.role === ROLE_SUB_ADMIN ? ROLE_SUB_ADMIN : 'user'
  const membership = user?.membership || 'free'
  return {
    isAdmin, role, membership,
    isSubAdmin: role === ROLE_SUB_ADMIN,
    isVIPPro: membership === MEMBERSHIP_VIP_PRO,
  }
}
