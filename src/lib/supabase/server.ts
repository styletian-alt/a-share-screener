/**
 * Supabase 服务端预留入口（第二阶段启用，严禁在 'use client' 组件中引用）。
 */

export interface SupabaseServerStatus {
  urlConfigured: boolean;
  anonKeyConfigured: boolean;
  serviceRoleConfigured: boolean;
  readyForCloudSync: boolean;
}

export function getSupabaseServerStatus(): SupabaseServerStatus {
  const urlConfigured = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL?.trim());
  const anonKeyConfigured = Boolean(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim());
  const serviceRoleConfigured = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());

  return {
    urlConfigured,
    anonKeyConfigured,
    serviceRoleConfigured,
    readyForCloudSync: urlConfigured && anonKeyConfigured,
  };
}
